//! A server peer owns the event FIFO. Forwarded links have a separate
//! foreground read, so neither a slow head nor a continuous stream of opens
//! can starve the other. Only the originating window can navigate.
mod overflow;

use super::{WINDOW, boundary, routes};
use crate::App;
use opencode_kit::client::Incoming;
use rune::Tx;
use serde_json::Value;
use std::cell::Cell;
use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

type Reply = Option<(routes::Verified, Value)>;
const DELAYS: [u64; 4] = [0, 100, 300, 750];

struct Slot {
    attempt: Attempt,
    reply: OnceLock<Result<Reply, ()>>,
}

#[derive(Clone, Copy)]
enum Attempt {
    Dedicated,
    Shared(&'static [u64]),
}

struct Notice {
    id: String,
    ready: Instant,
    remaining: &'static [u64],
}

#[derive(Default)]
enum Read {
    #[default]
    Idle,
    Pending {
        id: String,
        slot: Arc<Slot>,
        revision: Revision,
    },
}

enum Revision {
    Current,
    Promoted,
    Updated,
}

// Only the window owns the lifetime of a delayed open. Peers retain weak
// references to invalidate every waiting window on a shared deletion.
pub(super) struct Target {
    pub(super) id: String,
    pub(super) parent: Option<String>,
    state: Cell<TargetState>,
}

#[derive(Clone, Copy)]
enum TargetState {
    Live,
    Deleted,
}

impl Target {
    pub(super) fn new(id: String, parent: Option<String>) -> Rc<Self> {
        Rc::new(Self {
            id,
            parent,
            state: Cell::new(TargetState::Live),
        })
    }

    pub(super) fn deleted(&self) -> bool {
        matches!(self.state.get(), TargetState::Deleted)
    }
}

#[derive(Default)]
pub(crate) struct Queue {
    targets: Vec<std::rc::Weak<Target>>,
    foreground: Vec<Read>,
    events: [Read; 2],
    recovered: Read,
    waiting: VecDeque<Notice>,
    overflow: overflow::Overflow,
}

enum Event<'a> {
    Notice(&'a str),
    Recover(&'a str),
    Delete(&'a str),
    Watch(&'a Rc<Target>),
    Open(&'a str),
    Poll,
}

enum Effect {
    Verify(String, Weak<Slot>),
    Accept(Box<(routes::Verified, Value)>),
    Scan(Weak<overflow::Filter>, std::sync::mpsc::SyncSender<String>),
    Joined,
    None,
}

impl Read {
    fn start(&mut self, id: String, attempt: Attempt) -> Effect {
        let slot = Arc::new(Slot {
            attempt,
            reply: OnceLock::new(),
        });
        let effect = Effect::Verify(id.clone(), Arc::downgrade(&slot));
        *self = Self::Pending {
            id,
            slot,
            revision: Revision::Current,
        };
        effect
    }
}

impl Queue {
    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    fn reads(&mut self) -> impl Iterator<Item = &mut Read> {
        self.foreground
            .iter_mut()
            .chain(&mut self.events)
            .chain(std::iter::once(&mut self.recovered))
    }

    fn push(&mut self, id: &str) {
        if self.waiting.iter().any(|v| v.id == id) {
            return;
        }
        self.schedule(Notice {
            id: id.into(),
            ready: Instant::now(),
            remaining: &DELAYS[1..],
        });
    }

    fn schedule(&mut self, notice: Notice) {
        if self.waiting.len() == 128 {
            self.overflow.step(overflow::Event::Missed(&notice.id));
            return;
        }
        self.waiting.push_back(notice);
    }

    fn invalidate(&self, id: &str) {
        for target in self.targets.iter().filter_map(std::rc::Weak::upgrade) {
            if target.id == id || target.parent.as_deref() == Some(id) {
                target.state.set(TargetState::Deleted);
            }
        }
    }

    fn release(&mut self) {
        self.targets.retain(|t| t.strong_count() > 0);
        let mut restore = Vec::new();
        self.foreground.retain(|read| {
            let Read::Pending { id, revision, .. } = read else {
                return false;
            };
            if self
                .targets
                .iter()
                .any(|t| t.upgrade().is_some_and(|t| t.id == *id && !t.deleted()))
            {
                return true;
            }
            // The link may have promoted an unsolicited creation notice.
            // Return that work to the peer when its last window moves on.
            if !matches!(revision, Revision::Current) {
                restore.push(id.clone());
            }
            false
        });
        for id in restore {
            self.push(&id);
        }
    }

    fn step(&mut self, event: Event<'_>) -> Effect {
        match event {
            Event::Watch(target) => {
                self.release();
                let weak = Rc::downgrade(target);
                if !self.targets.iter().any(|t| t.ptr_eq(&weak)) {
                    self.targets.push(weak);
                }
            }
            Event::Open(id) | Event::Notice(id) | Event::Recover(id) => {
                for read in self.reads() {
                    if let Read::Pending {
                        id: active,
                        revision,
                        slot,
                    } = read
                        && active == id
                    {
                        // A completed miss cannot satisfy a newer link. Start
                        // its own foreground request before the next poll.
                        if matches!(event, Event::Open(_))
                            && matches!(slot.reply.get(), Some(Err(()) | Ok(None)))
                        {
                            *read = Read::Idle;
                            break;
                        }
                        if !matches!(event, Event::Open(_)) {
                            *revision = Revision::Updated;
                        }
                        return Effect::Joined;
                    }
                }
                if matches!(event, Event::Notice(_)) {
                    self.push(id);
                } else if matches!(event, Event::Recover(_)) {
                    self.waiting.retain(|v| v.id != id);
                    return self.recovered.start(id.into(), Attempt::Dedicated);
                } else {
                    let mut read = Read::Idle;
                    let effect = read.start(id.into(), Attempt::Dedicated);
                    if let Some(index) = self.waiting.iter().position(|v| v.id == id)
                        && let Read::Pending { revision, .. } = &mut read
                    {
                        self.waiting.remove(index);
                        *revision = Revision::Promoted;
                    }
                    self.foreground.push(read);
                    return effect;
                }
            }
            Event::Delete(id) => {
                self.invalidate(id);
                self.waiting.retain(|v| v.id != id);
                // An unknown parent is checked against the shared deletion
                // record when its proof arrives. Unrelated deletions must
                // never demote a direct read behind the event FIFO.
                for read in self.reads() {
                    if matches!(read, Read::Pending { id: active, .. } if active == id) {
                        *read = Read::Idle;
                    }
                }
            }
            Event::Poll => {
                self.release();
                // Harvest every lane before scheduling more work. A failed
                // lookup with a newer notice rejoins the tail, behind older IDs.
                let mut retry = None;
                let mut invalidated = None;
                for read in self.reads() {
                    let Read::Pending { id, slot, .. } = read else {
                        continue;
                    };
                    let Some(reply) = Arc::get_mut(slot).and_then(|s| s.reply.take()) else {
                        continue;
                    };
                    if let Ok(Some((proof, _))) = &reply
                        && proof.deleted()
                    {
                        invalidated = Some(std::mem::take(id));
                        *read = Read::Idle;
                        break;
                    }
                    let Read::Pending { id, revision, slot } = std::mem::take(read) else {
                        unreachable!()
                    };
                    if let Ok(Some(row)) = reply {
                        return Effect::Accept(Box::new(row));
                    }
                    if matches!(revision, Revision::Updated) {
                        retry = Some(Notice {
                            id,
                            ready: Instant::now(),
                            remaining: &DELAYS[1..],
                        });
                        break;
                    }
                    if reply.is_err()
                        && let Attempt::Shared([delay, remaining @ ..]) = slot.attempt
                    {
                        retry = Some(Notice {
                            id,
                            ready: Instant::now() + Duration::from_millis(*delay),
                            remaining,
                        });
                        break;
                    }
                }
                if let Some(id) = invalidated {
                    self.invalidate(&id);
                    return Effect::Joined;
                }
                if let Some(notice) = retry {
                    if self.targets.iter().any(|t| {
                        t.upgrade().is_some_and(|t| t.id == notice.id && !t.deleted())
                    }) {
                        return self.step(Event::Open(&notice.id));
                    }
                    self.schedule(notice);
                    return Effect::Joined;
                }
                // Retry sleeps must not occupy the peer's two event workers.
                // Take the oldest ready item so neither new nor retrying
                // notices can indefinitely pass the other group.
                let now = Instant::now();
                if let Some(read) = self.events.iter_mut().find(|r| matches!(r, Read::Idle))
                    && let Some(i) = self.waiting.iter().position(|v| v.ready <= now)
                    && let Some(v) = self.waiting.remove(i)
                {
                    return read.start(v.id, Attempt::Shared(v.remaining));
                }
                // A continuous burst can refill every freed FIFO slot. Reserve
                // one read for recovery so even a saturated peer makes progress.
                if matches!(self.recovered, Read::Idle) {
                    match self.overflow.step(overflow::Event::Poll) {
                        overflow::Effect::Found(id) => return self.step(Event::Recover(&id)),
                        overflow::Effect::Scan(filter, send) => return Effect::Scan(filter, send),
                        overflow::Effect::None => (),
                    }
                }
            }
        }
        Effect::None
    }

    fn busy(&self) -> bool {
        !self.waiting.is_empty()
            || !self.foreground.is_empty()
            || !matches!(self.recovered, Read::Idle)
            || self.events.iter().any(|r| !matches!(r, Read::Idle))
            || !matches!(self.overflow, overflow::Overflow::Idle)
    }
}

#[derive(Clone, Copy)]
pub(super) enum Open {
    Waiting,
    Verifying,
    LoadingDraft,
}

impl Open {
    pub(super) fn ready(&mut self, s: &mut App, target: &Rc<Target>) -> bool {
        let id = target.id.as_str();
        if matches!(self, Self::Waiting) {
            watch(s, target);
        }
        if !s.pages.has_pool() {
            return false;
        }
        // The process policy index can learn an ID before the peer gets its
        // model row. Verify both unknown and index-only IDs on the same lane.
        if !super::known(id) || s.session(id).is_none() {
            if matches!(self, Self::Waiting) && !s.queue.starts.has(id) {
                let effect = queue(s).borrow_mut().step(Event::Open(id));
                match effect {
                    Effect::Verify(id, slot) => {
                        verify(s, id, slot);
                        *self = Self::Verifying;
                    }
                    Effect::Joined => *self = Self::Verifying,
                    _ => (),
                }
            }
            return false;
        }
        if super::scope(s, id).is_err() {
            return false;
        }
        let mut requested = matches!(self, Self::LoadingDraft);
        let ready = super::recovery::ready(s, id, Some(&mut requested));
        if requested {
            *self = Self::LoadingDraft;
        }
        ready
    }
}

fn queue(s: &App) -> &std::cell::RefCell<Queue> {
    crate::windows::peer::discovery(s)
        .unwrap_or_else(|| &s.kernel.slots.untracked(&WINDOW).discovery)
}

pub(super) fn watch(s: &App, target: &Rc<Target>) {
    queue(s).borrow_mut().step(Event::Watch(target));
}

pub(super) fn valid(id: &str) -> bool {
    id.len() <= 256 && routes::valid_id(id)
}

pub(super) fn enqueue(s: &App, id: &str) {
    if !valid(id) {
        return;
    }
    queue(s).borrow_mut().step(Event::Notice(id));
    if let Some(wake) = crate::windows::peer::waker(s) {
        wake();
    }
}

// Deletion can precede adoption, when neither the child nor its parent is known locally.
pub(super) fn deleted(s: &App, id: &str) {
    if valid(id) {
        queue(s).borrow_mut().step(Event::Delete(id));
    }
}

fn retry<T>(
    delays: impl IntoIterator<Item = u64>,
    mut attempt: impl FnMut() -> Result<Option<T>, ()>,
) -> Option<T> {
    for delay in delays {
        std::thread::sleep(Duration::from_millis(delay));
        if !boundary::live() {
            break;
        }
        if let Ok(result) = attempt() {
            return result;
        }
    }
    None
}

fn verify(s: &App, id: String, pending: Weak<Slot>) {
    let wake = crate::windows::peer::waker(s);
    std::thread::spawn(move || {
        let Some(attempt) = pending.upgrade().map(|s| s.attempt) else {
            return;
        };
        let result = match attempt {
            Attempt::Shared(_) if !boundary::live() => Ok(None),
            Attempt::Shared(_) => routes::discover(&id),
            Attempt::Dedicated => Ok(retry(DELAYS, || {
                if pending.strong_count() == 0 {
                    return Ok(None);
                }
                routes::discover(&id)
            })),
        };
        if let Some(slot) = pending.upgrade()
            && slot.reply.set(result).is_ok()
        {
            drop(slot);
            drop(pending);
            if let Some(wake) = wake {
                wake();
            }
        }
    });
}

pub(super) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    super::recovery::initial_focus(s, tx);
    flush_page(s, tx);
    if !queue(s).borrow().busy() {
        return false;
    }
    let mut changed = false;
    for _ in 0..8 {
        let effect = queue(s).borrow_mut().step(Event::Poll);
        match effect {
            Effect::Accept(row) => {
                let (proof, row) = *row;
                if !routes::accept(proof) {
                    continue;
                }
                crate::windows::peer::touch(s);
                if let Some(parent) = row["parentID"].as_str() {
                    crate::subagents::jobs::discovered(s, parent);
                }
                let info = opencode_kit::model::parse_session(&row);
                crate::incoming::reply(s, Incoming::Info(info), tx);
                changed = true;
            }
            Effect::Verify(id, slot) => verify(s, id, slot),
            Effect::Scan(filter, send) => {
                std::thread::spawn(move || overflow::scan(filter, send));
            }
            Effect::Joined => (),
            Effect::None => break,
        }
    }
    if changed {
        crate::reconnect::after_discovery(s);
    }
    if queue(s).borrow().busy() {
        tx.wake_after(Duration::from_millis(50));
    }
    changed
}

// An older foreground page may have been fetched before final persistence.
// Do not let its in-flight deduplication consume the terminal refresh.
pub(crate) fn final_page(s: &mut App, id: &str) {
    if s.route.is_session(id) && super::known(id) {
        s.kernel.slots.get_mut(&WINDOW).final_page = Some(id.to_owned());
    }
}

fn flush_page(s: &mut App, tx: &mut Tx) {
    let Some(id) = &s.kernel.slots.untracked(&WINDOW).final_page else {
        return;
    };
    if !s.route.is_session(id) || !super::known(id) || !boundary::live() {
        s.kernel.slots.get_mut(&WINDOW).final_page = None;
    } else if s.pages.is_fetching_newest(id) || s.queue.starts.has(id) {
        tx.wake_after(Duration::from_millis(50));
    } else if let Some(id) = s.kernel.slots.get_mut(&WINDOW).final_page.take() {
        s.reload_session(&id);
    }
}

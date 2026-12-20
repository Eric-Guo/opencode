//! Resolve an event once, off the UI thread. The read that proves ownership
//! also supplies the model row, so a second Info read cannot lose the event.
use super::{WINDOW, boundary, routes};
use crate::App;
use opencode_kit::client::Incoming;
use rune::Tx;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

type Reply = Option<(routes::Verified, Value)>;

#[derive(Default)]
enum Read {
    #[default]
    Idle,
    Pending {
        slot: Arc<OnceLock<Reply>>,
        updated: bool,
        deleted: Vec<String>,
    },
}

#[derive(Default)]
pub(crate) struct Queue {
    // One additional bounded batch of unsolicited notices can wait behind a full page.
    backlog: VecDeque<String>,
    ids: VecDeque<String>,
    read: Read,
}

impl Queue {
    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    fn prioritize(&mut self, id: &str) -> bool {
        if id.len() > 256 || !routes::valid_id(id) {
            return false;
        }
        let first = usize::from(matches!(self.read, Read::Pending { .. }));
        if let Some(index) = self.ids.iter().position(|item| item == id) {
            if index <= first {
                return true;
            }
            self.ids.remove(index);
        } else if self.ids.len() >= 64 {
            return false;
        }
        self.backlog.retain(|v| v != id);
        self.ids.insert(first, id.to_owned());
        true
    }

    fn next(&mut self) -> Option<(String, Arc<OnceLock<Reply>>)> {
        if !matches!(self.read, Read::Idle) { return None; }
        let id = self.ids.front()?.clone();
        let slot = Arc::new(OnceLock::new());
        self.read = Read::Pending { slot: slot.clone(), updated: false, deleted: Vec::new() };
        Some((id, slot))
    }

    fn take(&mut self) -> Reply {
        let Read::Pending { slot, updated, deleted } = &mut self.read else { return None };
        let result = Arc::get_mut(slot)?.take()?;
        let retry = *updated && result.is_none();
        let result = result.filter(|(proof, _)| !deleted.iter().any(|id| proof.depends_on(id)));
        // A creation read can see an empty link before the Job is persisted.
        // Coalesce notifications for the in-flight head into one later read.
        if let Some(id) = self.ids.pop_front()
            && retry
        {
            self.ids.push_back(id);
        }
        self.read = Read::Idle;
        self.refill();
        result
    }

    fn refill(&mut self) {
        while self.ids.len() < 64 {
            let Some(id) = self.backlog.pop_front() else { break };
            self.ids.push_back(id);
        }
    }
}

// A forwarded link can arrive while the peer is verifying a full event queue.
// Keep the request in the originating window until space opens. Never evict
// the active read or an earlier creation, and never retry a denied read here.
#[derive(Clone, Copy)]
pub(super) enum Open {
    Waiting,
    Verifying,
    LoadingDraft,
}

impl Open {
    pub(super) fn ready(&mut self, s: &mut App, id: &str) -> bool {
        if !super::known(id) {
            if matches!(self, Self::Waiting) && queue(s).borrow_mut().prioritize(id) {
                *self = Self::Verifying;
            }
            return false;
        }
        if !s.pages.has_pool() || super::scope(s, id).is_err() {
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
    crate::windows::peer::discovery(s).unwrap_or_else(|| &s.kernel.slots.untracked(&WINDOW).discovery)
}

pub(super) fn enqueue(s: &App, id: &str) {
    if id.len() > 256 || !routes::valid_id(id) { return; }
    let mut queue = queue(s).borrow_mut();
    // Job and execution notices can both overtake creation verification.
    if queue.ids.front().is_some_and(|v| v == id)
        && let Read::Pending { updated, .. } = &mut queue.read
    {
        *updated = true;
        return;
    }
    if queue.ids.iter().chain(&queue.backlog).any(|v| v == id) { return; }
    if queue.ids.len() < 64 {
        queue.ids.push_back(id.into());
    } else if queue.backlog.len() < 64 {
        queue.backlog.push_back(id.into());
    }
    drop(queue);
    if let Some(wake) = crate::windows::peer::waker(s) { wake(); }
}

// Deletion can precede adoption, when neither the child nor its parent is known locally.
pub(super) fn deleted(s: &App, id: &str) {
    if id.len() > 256 || !routes::valid_id(id) { return; }
    let mut q = queue(s).borrow_mut();
    let head = q.ids.front().is_some_and(|v| v == id);
    q.ids.retain(|v| v != id);
    q.backlog.retain(|v| v != id);
    if let Read::Pending { deleted, .. } = &mut q.read {
        if head {
            q.read = Read::Idle;
        } else if deleted.len() < 64 {
            deleted.push(id.into());
        } else {
            // The held proof can no longer be checked against every deletion.
            q.read = Read::Idle;
            q.ids.pop_front();
        }
    }
    q.refill();
}

pub(super) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    super::recovery::initial_focus(s, tx);
    flush_page(s, tx);
    if queue(s).borrow().ids.is_empty() { return false; }
    let mut changed = false;
    let result = queue(s).borrow_mut().take();
    if let Some((proof, row)) = result
        && routes::accept(proof)
    {
        crate::windows::peer::touch(s);
        // An idle-held Job has no active execution. Recover the missed update from the
        // verified owner tree even when the server sends no further start events.
        if let Some(parent) = row["parentID"].as_str() {
            crate::subagents::jobs::list(s, parent);
        }
        let info = opencode_kit::model::parse_session(&row);
        crate::incoming::reply(s, Incoming::Info(info), tx);
        crate::reconnect::after_discovery(s);
        changed = true;
    }
    let next = queue(s).borrow_mut().next();
    if let Some((id, slot)) = next {
        let wake = crate::windows::peer::waker(s);
        let pending = Arc::downgrade(&slot);
        std::thread::spawn(move || {
            let mut result = None;
            for delay in [0, 100, 300, 750] {
                std::thread::sleep(Duration::from_millis(delay));
                if pending.strong_count() == 0 || !boundary::live() { break; }
                if let Ok(row) = routes::discover(&id) {
                    result = row;
                    break;
                }
            }
            if let Some(slot) = pending.upgrade() {
                let _ = slot.set(result);
                drop(slot);
                drop(pending);
                if let Some(wake) = wake { wake(); }
            }
        });
    }
    if !queue(s).borrow().ids.is_empty() {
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
    let Some(id) = &s.kernel.slots.untracked(&WINDOW).final_page else { return };
    if !s.route.is_session(id) || !super::known(id) || !boundary::live() {
        s.kernel.slots.get_mut(&WINDOW).final_page = None;
    } else if s.pages.is_fetching_newest(id) || s.queue.starts.has(id) {
        tx.wake_after(Duration::from_millis(50));
    } else if let Some(id) = s.kernel.slots.get_mut(&WINDOW).final_page.take() {
        s.reload_session(&id);
    }
}

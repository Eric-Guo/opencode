//! An external link can precede session metadata, the page pool or a saved
//! draft. A later selection, including a round trip to the same route, wins.
use super::discovery::{Open, Target};
use super::{WINDOW, boundary, discovery, recovery, routes};
use crate::App;
use rune::{Tracked, Tx};
use std::rc::Rc;
use std::time::{Duration, Instant};

#[derive(PartialEq, Eq)]
struct Origin {
    route: u64,
    settings: u64,
    peer: u64,
}

impl Origin {
    fn of(s: &App) -> Self {
        Self {
            route: Tracked::version(&s.route),
            settings: s.kernel.slots.version(&crate::settings::SETTINGS_SCREEN),
            peer: crate::windows::peer::token(s),
        }
    }
}

#[derive(Default)]
pub(super) enum Navigation {
    #[default]
    Idle,
    Pending(Box<Request>),
}

pub(super) struct Request {
    target: Rc<Target>,
    origin: Origin,
    expires: Instant,
    stage: Open,
    closed: Vec<String>,
}

enum Event<'a> {
    Begin(Request),
    Cancel,
    Close(&'a str),
    Poll(Origin, Instant),
    Waiting(Open),
    Ready(Option<String>),
}

enum Effect {
    None,
    Wake,
    Check(Rc<Target>, Open),
    Navigate(String),
    Unavailable,
}

impl Navigation {
    fn step(&mut self, event: Event<'_>) -> Effect {
        match event {
            Event::Begin(req) => {
                *self = Self::Pending(Box::new(req));
                return Effect::Wake;
            }
            Event::Cancel => *self = Self::Idle,
            Event::Close(id) => {
                let Self::Pending(req) = self else {
                    return Effect::None;
                };
                if req.target.id == id || req.target.parent.as_deref() == Some(id) {
                    *self = Self::Idle;
                } else if req.target.parent.is_none() && discovery::valid(id) {
                    // A forwarded child ID may arrive without ancestry. Keep
                    // this window's closes until its parent is proven.
                    if req.closed.len() == 128 {
                        *self = Self::Idle;
                    } else {
                        req.closed.push(id.to_owned());
                    }
                }
            }
            Event::Poll(origin, now) => {
                if let Self::Pending(req) = self {
                    // A forwarded URL can arrive before this window first
                    // joins its peer. Once attached it may never cross peers.
                    if req.origin.peer == 0 {
                        req.origin.peer = origin.peer;
                    }
                    if req.origin != origin || req.target.deleted() {
                        *self = Self::Idle;
                    } else if now >= req.expires {
                        *self = Self::Idle;
                        return Effect::Unavailable;
                    } else {
                        return Effect::Check(req.target.clone(), req.stage);
                    }
                }
            }
            Event::Waiting(stage) => {
                if let Self::Pending(req) = self {
                    req.stage = stage;
                    return Effect::Wake;
                }
            }
            Event::Ready(parent) => {
                if let Self::Pending(req) = std::mem::take(self)
                    && parent.is_none_or(|id| !req.closed.contains(&id))
                {
                    return Effect::Navigate(req.target.id.clone());
                }
            }
        }
        Effect::None
    }

    pub(super) fn cancel(&mut self) {
        self.step(Event::Cancel);
    }

    pub(super) fn close(&mut self, id: &str) {
        self.step(Event::Close(id));
    }
}

pub(crate) fn open_link(s: &mut App, id: String, tx: &mut Tx) {
    let _ = routes::startup();
    begin(s, id, None, tx);
}

// Tool payloads can come from an import. A real child belonging to another
// parent is not a valid target for this specific action.
pub(crate) fn open_child(s: &mut App, parent: &str, child: &str, tx: &mut Tx) {
    if !discovery::valid(parent) || !super::known(parent) {
        return;
    }
    let _ = routes::startup();
    begin(s, child.to_owned(), Some(parent.to_owned()), tx);
    poll_open(s, tx);
}

fn begin(s: &mut App, id: String, parent: Option<String>, tx: &mut Tx) {
    if !boundary::live() || !discovery::valid(&id) || s.composer.is_composing() {
        return;
    }
    let parent = parent.or_else(|| routes::parent(&id));
    let target = Target::new(id, parent);
    discovery::watch(s, &target);
    let req = Request {
        target,
        origin: Origin::of(s),
        // A child proof needs three independent two-second reads; transient
        // failures can exhaust the old six-second window on the first attempt.
        expires: Instant::now() + Duration::from_secs(30),
        stage: Open::Waiting,
        closed: Vec::new(),
    };
    if matches!(
        s.kernel
            .slots
            .get_mut(&WINDOW)
            .pending
            .step(Event::Begin(req)),
        Effect::Wake
    ) {
        tx.wake_after(Duration::ZERO);
    }
}

pub(super) fn poll_open(s: &mut App, tx: &mut Tx) -> bool {
    if !s.window.is_settings()
        && s.pages.has_pool()
        && !crate::launch::waiting(s)
        && let Some(id) = routes::startup()
    {
        open_link(s, id, tx);
    }
    if matches!(s.kernel.slots.untracked(&WINDOW).pending, Navigation::Idle) {
        return false;
    }
    let event = if s.composer.is_composing() || !boundary::live() {
        Event::Cancel
    } else {
        Event::Poll(Origin::of(s), Instant::now())
    };
    let mut effect = s.kernel.slots.get_mut(&WINDOW).pending.step(event);
    if let Effect::Check(target, mut stage) = effect {
        let event = if let Some(parent) = &target.parent
            && super::known(&target.id)
            && (routes::parent(&target.id).as_deref() != Some(parent.as_str())
                || s.session(&target.id)
                    .is_some_and(|row| row.parent.as_deref() != Some(parent.as_str())))
        {
            Event::Cancel
        } else if stage.ready(s, &target) {
            Event::Ready(routes::parent(&target.id))
        } else {
            Event::Waiting(stage)
        };
        effect = s.kernel.slots.get_mut(&WINDOW).pending.step(event);
    }
    match effect {
        Effect::Navigate(id) => {
            s.open(&id, tx);
            if s.route.is_session(&id) {
                tx.settle();
            }
            true
        }
        Effect::Unavailable => {
            *s.diag.status = "Session or draft unavailable · Retry from the sidebar".into();
            true
        }
        Effect::Wake => {
            tx.wake_after(Duration::from_millis(32));
            false
        }
        _ => false,
    }
}

// Even a deliberate selection of the current tab supersedes a pending link.
pub(crate) fn select(s: &mut App, id: &str, tx: &mut Tx) -> bool {
    s.kernel.slots.get_mut(&WINDOW).pending.cancel();
    prepare(s, id, tx)
}

pub(crate) fn prepare(s: &mut App, id: &str, tx: &mut Tx) -> bool {
    if !super::known(id) || s.session(id).is_none() {
        begin(s, id.to_owned(), None, tx);
        return false;
    }
    if !super::can_open(s, id) {
        return false;
    }
    if recovery::ready(s, id, None) {
        return true;
    }
    begin(s, id.to_owned(), None, tx);
    false
}

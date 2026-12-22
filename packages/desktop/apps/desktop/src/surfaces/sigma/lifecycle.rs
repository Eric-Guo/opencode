//! The shell can select a new route before the old document has saved. Keep that
//! document mounted for persistence only until it acknowledges or the user intervenes.
use super::{
    App, EMBEDS, EmbedAction, PLUGIN, WINDOW, Window, boundary, bridge, destination, direct, embeds,
};
use rune::Tx;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
pub(super) enum Departure {
    None,
    Saving {
        why: Reason,
        attempt: u64,
        until: Instant,
    },
    Recover {
        why: Reason,
        attempt: u64,
    },
    Finished(Reason),
}

#[derive(Clone, Copy)]
pub(super) enum Reason {
    Navigate,
    Close,
}

enum Event {
    Leave(Reason),
    Reply(u64, bool),
    Timeout,
    Retry,
    Discard,
}

impl Departure {
    pub fn pending(self) -> bool {
        !matches!(self, Self::None)
    }

    fn step(&mut self, event: Event) -> Option<u64> {
        use Departure::*;
        // Close takes over the existing decision, including a reply that
        // arrived before the shell processed the pending navigation.
        if let Event::Leave(Reason::Close) = event
            && let Saving { why, .. } | Recover { why, .. } | Finished(why) = self
        {
            *why = Reason::Close;
            return Option::None;
        }
        let (why, attempt) = match (*self, event) {
            (None, Event::Leave(why)) => (why, 1),
            (Recover { why, attempt }, Event::Retry) => (why, attempt + 1),
            (Saving { why, attempt, .. }, Event::Reply(n, saved)) if n == attempt => {
                *self = if saved {
                    Finished(why)
                } else {
                    Recover { why, attempt }
                };
                return Option::None;
            }
            (Saving { why, attempt, .. }, Event::Timeout) => {
                *self = Recover { why, attempt };
                return Option::None;
            }
            (Recover { why, .. }, Event::Discard) => {
                *self = Finished(why);
                return Option::None;
            }
            _ => return Option::None,
        };
        *self = Saving {
            why,
            attempt,
            until: Instant::now() + Duration::from_secs(8),
        };
        Some(attempt)
    }

    pub fn reply(&mut self, attempt: u64, saved: bool) {
        self.step(Event::Reply(attempt, saved));
    }
}

fn signal(s: &mut App, tx: &mut Tx, event: Event) {
    let Window::Active(m) = s.kernel.slots.get_mut(&WINDOW) else {
        return;
    };
    let expired = matches!(event, Event::Timeout);
    if let Some(attempt) = m.departure.step(event)
        && let Some(id) = m.embed().map(str::to_owned)
    {
        m.cancel_reads();
        tx.wake_after(Duration::from_secs(8));
        bridge::post(
            s,
            tx,
            id,
            serde_json::json!({"kind":"flush", "attempt":attempt}),
        );
    } else if expired && let Some(id) = m.embed().map(str::to_owned) {
        bridge::post(s, tx, id, serde_json::json!({"kind":"recover"}));
    }
    tx.instant();
}

pub(super) fn recover(s: &mut App, tx: &mut Tx, retry: bool) {
    signal(s, tx, if retry { Event::Retry } else { Event::Discard });
}

pub(crate) fn defer_close(s: &mut App, tx: &mut Tx) -> bool {
    let w = s.kernel.slots.untracked(&WINDOW);
    let Window::Active(m) = w else {
        return matches!(w, Window::Closing);
    };
    if !m.ready() || !m.lease.live() || !m.attached(s) {
        return false;
    }
    signal(s, tx, Event::Leave(Reason::Close));
    true
}

pub(super) fn route(s: &mut App, tx: &mut Tx) -> bool {
    let next = destination(s);
    let w = s.kernel.slots.untracked(&WINDOW);
    if matches!(w, Window::Closing) {
        return false;
    }
    let mut close = false;
    let mut failed = false;
    let mut old = None;
    if let Window::Active(m) = w {
        let same = next == Some(m.lease.agent) && direct(s) == m.lease.session.as_deref();
        let live = boundary::permitted()
            && (m.lease.agent != "plm-meeting" || crate::servers::sidecar::sigma::meeting_available())
            && m.attached(s)
            && (same && !m.departure.pending() || m.lease.live());
        if live {
            if let Some(until) = m.deadline() {
                tx.wake_after(until.saturating_duration_since(Instant::now()));
            }
            match m.departure {
                Departure::None if same => return false,
                Departure::None if m.ready() => {
                    signal(s, tx, Event::Leave(Reason::Navigate));
                    return true;
                }
                Departure::Saving { until, .. } => {
                    if Instant::now() < until {
                        tx.wake_after(until.saturating_duration_since(Instant::now()));
                        return false;
                    }
                    signal(s, tx, Event::Timeout);
                    return true;
                }
                Departure::Recover { .. } => return false,
                Departure::Finished(_) | Departure::None => (),
            }
        }
        // Losing the lease bypasses the save, but still honors a pending Close.
        close = match m.departure {
            Departure::Saving { why, .. }
            | Departure::Recover { why, .. }
            | Departure::Finished(why) => {
                matches!(why, Reason::Close)
            }
            Departure::None => false,
        };
        failed = same && !live;
        old = m.embed().map(str::to_owned);
    } else if w.name() == next {
        return false;
    }
    s.kernel
        .slots
        .get_mut(&WINDOW)
        .step(close.then_some(Window::Closing));
    if let Some(id) = old
        && s.kernel
            .slots
            .untracked(&EMBEDS)
            .get_owned(PLUGIN, &id)
            .is_some()
    {
        embeds::apply_action(s, &PLUGIN.into(), EmbedAction::Close { id }, tx);
    }
    if close {
        tx.close_window();
        return true;
    }
    if let Some(name) = next {
        s.composer.focused = false;
        tx.blur();
        let mount = if failed {
            None
        } else {
            bridge::Mount::new(name, &s.window.id, direct(s))
        };
        if let Some(until) = mount.as_ref().and_then(bridge::Mount::deadline) {
            tx.wake_after(until.saturating_duration_since(Instant::now()));
        }
        let state = mount.map_or(Window::Unavailable(name), |m| Window::Active(Box::new(m)));
        s.kernel.slots.get_mut(&WINDOW).step(Some(state));
    }
    true
}

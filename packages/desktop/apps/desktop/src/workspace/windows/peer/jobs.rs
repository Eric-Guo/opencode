//! Job trackers belong to windows, but a peer verifies a dropped SSE update
//! only once. Keep the follow-up request with each surviving member.
use super::wake;
use crate::App;
use opencode_kit::model::{JobListScope, JobRefresh};
use rune::Tracked;
use std::sync::Arc;
use std::sync::atomic::Ordering;

pub(crate) fn discovered(s: &mut App, parent: &str) {
    let link = Tracked::untracked(&s.store);
    if let Some(peer) = &link.peer {
        for member in peer
            .members
            .borrow_mut()
            .iter_mut()
            .filter(|m| m.token != link.token)
        {
            member.jobs.request(JobListScope::Tree(parent.to_owned()));
        }
        // The discovering window will touch the shared session data and wake peers.
    }
    opencode_feature_subagents::jobs::list(s, parent);
}

// The window that issued Stop can close before the reply lands. Signal the
// peer from the worker before returning its window-local completion.
pub(crate) fn stop_waker(s: &App) -> Option<rune::Waker> {
    let peer = Tracked::untracked(&s.store).peer.as_ref()?;
    let signal = Arc::downgrade(&peer.job_stop);
    let wake = wake::make_waker(peer.wakers.clone(), wake::WakePolicy::VisibleOrLeader);
    Some(Arc::new(move || {
        if let Some(signal) = signal.upgrade() {
            signal.store(true, Ordering::Release);
            wake();
        }
    }))
}

pub(crate) fn poll(s: &mut App) -> bool {
    let link = Tracked::untracked(&s.store);
    let Some(peer) = link.peer.as_ref() else {
        return false;
    };
    let stopped =
        peer.job_stop.load(Ordering::Acquire) && peer.job_stop.swap(false, Ordering::AcqRel);
    let action = {
        let mut members = peer.members.borrow_mut();
        if stopped {
            for member in &mut *members {
                member.jobs.request(JobListScope::All);
            }
        }
        members
            .iter_mut()
            .find(|m| m.token == link.token)
            .map(|m| std::mem::take(&mut m.jobs))
    };
    let Some(JobRefresh::Needed(scope)) = action else {
        return false;
    };
    if !crate::surfaces::sigma::boundary::permitted() {
        return false;
    }
    if stopped {
        crate::reconnect::after_discovery(s);
    }
    opencode_feature_subagents::jobs::refresh(s, scope);
    true
}

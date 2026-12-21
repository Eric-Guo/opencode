//! A verified response can wait in a worker or window queue across a deletion.
//! Recheck the shared index without another service read before applying it.
use super::{boundary, known, routes};
use crate::App;
use opencode_feature_subagents::{JobListReply, SubagentReply, SubagentsHost};
use opencode_kit::client::Incoming;
use opencode_kit::model::{JobInfo, JobKind};

pub(crate) fn filter(m: &mut Incoming) -> bool {
    match m {
        // Settle the attempt even when another window deleted the fork
        // after approval. A successful receipt would reopen it with a draft.
        Incoming::Settled { ticket, result: Ok(fork) }
            if ticket.kind == opencode_kit::client::TicketKind::Fork
                && fork.as_ref().is_some_and(|row| !known(&row.id)) =>
        {
            *fork = None;
        }
        Incoming::Sessions { sessions, .. } => sessions.retain(|row| known(&row.id)),
        Incoming::Children { parent, sessions } => {
            if !known(parent) {
                return false;
            }
            sessions.retain(|row| known(&row.id));
        }
        Incoming::Active { ids, .. } => ids.retain(|id| known(id)),
        Incoming::Info(row) | Incoming::Created(row, _) => return known(&row.id),
        Incoming::Messages { session, .. } | Incoming::Inbox { session, .. } => {
            return known(session);
        }
        _ => (),
    }
    true
}

pub(crate) fn current(job: &JobInfo) -> bool {
    boundary::permitted()
        && known(&job.session_id)
        && match &job.kind {
            JobKind::Subagent {
                child_session_id, ..
            } => routes::parent(child_session_id).as_deref() == Some(job.session_id.as_str()),
            _ => true,
        }
}

pub(crate) fn jobs(mut reply: SubagentReply) -> SubagentReply {
    if !boundary::permitted() {
        return SubagentReply::None;
    }
    if let SubagentReply::Jobs {
        result: JobListReply::Supported(rows),
        ..
    } = &mut reply
    {
        rows.retain(current);
    }
    reply
}

pub(super) fn forget(s: &mut App, id: &str) {
    let scope = s.server_scope().to_owned();
    if let Some(tracker) = s.shells_mut().jobs.get_mut(&scope)
        && tracker.forget_session(id)
    {
        s.working_jobs_changed();
    }
}

// Only a typed SessionNotFoundError becomes LookupMissing. A list omission
// or interrupted lookup alone cannot establish deletion.
pub(crate) fn missing_root(s: &mut App, id: &str) -> bool {
    if !known(id) || routes::parent(id).is_some() {
        return false;
    }
    super::discovery::deleted(s, id);
    routes::remove(id);
    forget(s, id);
    true
}

pub(crate) fn import_current(reply: &opencode_feature_projects::ProjectsReply) -> bool {
    if let opencode_feature_projects::ProjectsReply::SessionImported { result, .. } = reply
        && let Ok(row) = result.as_ref()
    {
        return known(&row.id);
    }
    true
}

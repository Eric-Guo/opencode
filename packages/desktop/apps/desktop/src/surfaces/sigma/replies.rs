//! A verified response can wait in a worker or window queue across a deletion.
//! Recheck the shared index without another service read before applying it.
use super::{boundary, known, routes};
use crate::App;
use opencode_feature_subagents::{JobListReply, SubagentReply, SubagentsHost};
use opencode_kit::client::Incoming;
use opencode_kit::model::{JobInfo, JobKind};

pub(crate) fn filter(m: &mut Incoming) -> bool {
    match m {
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

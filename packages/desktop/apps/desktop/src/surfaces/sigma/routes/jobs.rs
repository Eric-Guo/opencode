//! Notification consumption must not change ancestry. Only the service's
//! durable Job link can establish it. Imported tool results never qualify.
use super::{Binding, Grant, Phase, Target, Verified, sigma, valid_id};
use serde_json::Value;
use std::path::PathBuf;

pub(super) fn child(b: &Binding, row: &Value, grant: &Grant) -> Result<Option<Verified>, ()> {
    let id = row["id"].as_str().ok_or(())?;
    let parent = row["parentID"].as_str().ok_or(())?;
    if !valid_id(parent) || id == parent { return Err(()); }
    if row["agent"] != "explore"
        || !sigma::identity::authorized("explore") || row["location"].get("workspaceID").is_some()
    {
        return Ok(None);
    }
    let root = b.metadata(parent, grant)?;
    if !root["parentID"].is_null() && !root["parentID"].as_str().is_some_and(valid_id) {
        return Err(());
    }
    if !root["parentID"].is_null() || root["location"] != row["location"]
        || !matches!(root["agent"].as_str(), Some("7777" | "cybros-bi" | "plm-meeting"))
    {
        return Ok(None);
    }
    let Some(owner) = b.confirmed(&root) else { return Ok(None) };
    let response = b.read(&format!("/api/experimental/job/link/{id}"), grant)?;
    let link = match response["data"].as_array().ok_or(())?.as_slice() {
        [] => return Ok(None),
        [link] => link,
        _ => return Err(()),
    };
    if link["childSessionID"] != id || !link["sessionID"].as_str().is_some_and(valid_id) || link["agent"].as_str().is_none_or(str::is_empty) {
        return Err(());
    }
    if link["sessionID"] != parent || link["agent"] != "explore" {
        return Ok(None);
    }
    Ok(Some(Verified {
        owner: Some(owner),
        target: Target {
            session: id.into(),
            directory: PathBuf::from(row["location"]["directory"].as_str().ok_or(())?),
            agent: "explore",
            parent: Some(parent.into()),
        },
    }))
}

// The UI event drain may only consult already verified targets.
pub(super) fn visible(b: &Binding, job: &Value) -> bool {
    let Some(owner) = job["sessionID"].as_str().and_then(|id| b.get(id)) else { return false };
    if owner.parent.is_some() { return false; }
    if job["kind"] != "subagent" { return true; }
    // Only the service's child-keyed Job can be stopped via the child ID.
    if job["id"] != job["childSessionID"] { return false; }
    job["childSessionID"].as_str().and_then(|id| b.get(id)).is_some_and(|t| {
        t.parent.as_deref() == Some(owner.session.as_str())
            && t.directory == owner.directory && job["agent"] == t.agent
    })
}

pub(super) fn allow(
    b: &Binding,
    method: &str,
    route: &str,
    path: &str,
    phase: Phase<'_>,
) -> Option<()> {
    if method == "GET" && route == "/api/experimental/job" {
        if let Some((_, query)) = path.split_once('?') {
            for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
                if key == "sessionID" {
                    b.resolve(&value).ok()??;
                }
            }
        }
        if let Phase::Response {
            status: 200, bytes, ..
        } = phase
        {
            let mut response: Value = serde_json::from_slice(bytes).ok()?;
            let items = response["data"].as_array_mut()?;
            let grant = super::super::account::current()?;
            // Only one follow-up may remain after coalescing several trees.
            // Retry a failed proof in isolation. Never turn a previously
            // visible Job idle on an inconclusive metadata read.
            let verify = |job: &Value| -> Result<bool, ()> {
                let owner = job["sessionID"].as_str().ok_or(())?;
                if b.lookup(owner, grant)?.is_none() { return Ok(false); }
                if job["kind"] == "subagent" {
                    let child = job["childSessionID"].as_str().ok_or(())?;
                    if b.refresh(child, grant)?.is_none() { return Ok(false); }
                }
                Ok(visible(b, job))
            };
            let mut allowed = Vec::new();
            for job in std::mem::take(items) {
                match verify(&job).or_else(|_| verify(&job)) {
                    Ok(true) => allowed.push(job),
                    Err(()) if visible(b, &job) => return None,
                    _ => (),
                }
            }
            allowed.retain(|job| visible(b, job));
            *items = allowed;
            *bytes = serde_json::to_vec(&response).ok()?;
        }
        return Some(());
    }
    if method != "POST" || route != path {
        return None;
    }
    let id = route
        .strip_prefix("/api/experimental/job/")?
        .strip_suffix("/cancel")?;
    if id.is_empty() || id.contains('/') {
        return None;
    }
    if let Phase::Dispatch(body, _) = phase {
        if body.is_some() {
            return None;
        }
        let grant = super::super::account::current()?;
        let jobs = b.read("/api/experimental/job?status=running", grant).ok()?;
        let job = jobs["data"]
            .as_array()?
            .iter()
            .find(|job| job["id"] == id)?;
        if job["status"] != "running" || valid_id(id) && job["kind"] != "subagent" {
            return None;
        }
        b.refresh(job["sessionID"].as_str()?, grant).ok()??;
        if job["kind"] == "subagent" {
            b.refresh(job["childSessionID"].as_str()?, grant).ok()??;
        }
        if !visible(b, job) {
            return None;
        }
    }
    Some(())
}

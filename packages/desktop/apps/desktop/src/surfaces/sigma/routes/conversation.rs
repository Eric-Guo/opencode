//! Only the operations used by the conversation UI cross these exceptional
//! routes. Directory-scoped forms have no session row to establish their owner.
use super::{Binding, Phase, Target, sigma, valid_id};
use serde_json::Value;
use std::path::Path;

fn identifier(id: &str, prefix: &str) -> bool {
    id.starts_with(prefix)
        && id.len() > prefix.len()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn matching(source: &Target, dest: &Target) -> bool {
    source.session != dest.session
        && source.agent == dest.agent
        && source.directory == dest.directory
}

fn imported(b: &Binding, body: &Value) -> Option<Target> {
    let target = b.confirmed(&body["info"])?;
    if body
        .as_object()?
        .keys()
        .any(|k| !matches!(k.as_str(), "info" | "location" | "messages"))
        || body["location"] != body["info"]["location"]
        || body["location"].as_object()?.len() != 1
        || body["info"].get("fork").is_some()
        || body["info"].get("parentID").is_some()
        || !super::consistent(&body["info"], &target)
        || !body["messages"].as_array()?.iter().all(|message| {
            message["id"]
                .as_str()
                .is_some_and(|id| identifier(id, "msg_"))
                && super::consistent(message, &target)
        })
    {
        return None;
    }
    Some(target)
}

// A deleted ID can still occur in queued pages, proofs and window replies.
// Keep it retired. Only rewrite session references after validating the
// original transcript, so a foreign reference cannot be laundered by import.
fn rekey(value: &mut Value, id: &Value) {
    match value {
        Value::Object(map) => {
            for (key, v) in map {
                match key.as_str() {
                    "sessionID" | "sessionId" => *v = id.clone(),
                    _ => rekey(v, id),
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(|v| rekey(v, id)),
        _ => (),
    }
}

pub(super) fn transfer(b: &Binding, source: Option<&str>, phase: Phase<'_>) -> Option<()> {
    let (bytes, response) = match phase {
        Phase::Request => return Some(()),
        Phase::PrepareImport(body) => {
            if source.is_some() { return None; }
            let id = body["info"]["id"].as_str()?;
            if b.targets.read().ok()?.removed.contains_key(id) {
                imported(b, body)?;
                let fresh = Value::String(opencode_kit::client::session_id());
                rekey(body, &fresh);
                body["info"]["id"] = fresh;
            }
            return Some(());
        }
        Phase::Choice(_) => return None,
        Phase::Dispatch(bytes, _) => (bytes?, None),
        Phase::Response {
            status,
            request,
            bytes,
        } => {
            if !(200..300).contains(&status) {
                return Some(());
            }
            if status != 200 {
                return None;
            }
            (request?, Some(serde_json::from_slice::<Value>(bytes).ok()?))
        }
    };
    let body: Value = serde_json::from_slice(bytes).ok()?;
    let Some(id) = source else {
        let expected = imported(b, &body)?;
        if let Some(reply) = response {
            let row = &reply["data"];
            if b.confirmed(row)? != expected || !row["permissions"].is_null() {
                return None;
            }
            b.adopt(row)?;
        } else if !b.available(&expected.session) {
            return None;
        }
        return Some(());
    };
    let source = b.resolve(id).ok()??;
    if source.parent.is_some() { return None; }
    // Electron forks immediately before the chosen user message.
    let before = body["before"].as_str()?;
    if body.as_object()?.len() != 1 || !identifier(before, "msg_") {
        return None;
    }
    let Some(reply) = response else {
        if !sigma::verify_target(id, source.agent, &source.directory) {
            return None;
        }
        let message = sigma::history(&format!("/api/session/{id}/message/{before}"))?;
        return (message["data"]["id"] == before && message["data"]["type"] == "user")
            .then_some(());
    };
    let row = &reply["data"];
    let fork = &row["fork"];
    if !matching(&source, &b.confirmed(row)?)
        || fork["sessionID"] != id
        || fork["boundary"]["type"] != "before"
        || fork["boundary"]["messageID"] != before
    {
        return None;
    }
    b.adopt(row)?;
    Some(())
}

fn directory_allowed(b: &Binding, directory: &str) -> bool {
    let dir = Path::new(directory);
    // A global elicitation has no agent. Do not fall back to OpenCode for
    // a directory reserved by a hidden agent.
    let agent = if dir == b.root.join("7777") {
        "7777"
    } else if dir == b.root.join("BI") {
        "cybros-bi"
    } else if dir == b.root.join("agent-plm-meeting") {
        "plm-meeting"
    } else {
        "build"
    };
    b.scope(agent, dir).is_some()
}

// Parsing accepts both the SSE envelope and the per-form legacy directory.
// Neither may redirect an elicitation away from the verified local location.
fn same_location(v: &Value, directory: &str) -> bool {
    v.get("directory").is_none_or(|d| d == directory)
        && v.get("workspaceID").is_none()
        && ["eventLocation", "location"].iter().all(|key| {
            v.get(key).is_none_or(|l| l["directory"] == directory && l.get("workspaceID").is_none())
        })
}

pub(super) fn global_event(b: &Binding, ty: &str, data: &Value) -> bool {
    let form = data.get("form").unwrap_or(data);
    let directory = data["eventLocation"]["directory"]
        .as_str()
        .or_else(|| data["location"]["directory"].as_str());
    directory.is_some_and(|d| {
        directory_allowed(b, d) && same_location(data, d) && same_location(form, d)
    }) && form["sessionID"] == "global"
        && form["id"].as_str().is_some_and(|id| identifier(id, "frm_"))
        && match ty {
            "form.created" => form["metadata"]["kind"] == "mcp-elicitation",
            "form.replied" | "form.cancelled" => true,
            _ => false,
        }
}

pub(super) fn list(b: &Binding, path: &str, phase: Phase<'_>) -> Option<()> {
    let (_, query) = path.split_once('?')?;
    let mut pairs = url::form_urlencoded::parse(query.as_bytes());
    let (key, dir) = pairs.next()?;
    if key != "location[directory]" || pairs.next().is_some() || !directory_allowed(b, &dir) {
        return None;
    }
    if let Phase::Response { status, bytes, .. } = phase {
        if !(200..300).contains(&status) {
            return Some(());
        }
        if status != 200 {
            return None;
        }
        let mut response: Value = serde_json::from_slice(bytes).ok()?;
        if response["location"]["directory"] != dir.as_ref() || !same_location(&response, &dir) {
            return None;
        }
        response["data"].as_array_mut()?.retain(|v| {
            if let Some(id) = v["sessionID"].as_str().filter(|id| valid_id(id)) {
                return b.resolve(id).ok().flatten().is_some_and(|t|
                    t.directory == Path::new(dir.as_ref()) && same_location(v, &dir));
            }
            v["sessionID"] == "global"
                && v["metadata"]["kind"] == "mcp-elicitation"
                && v["id"].as_str().is_some_and(|id| identifier(id, "frm_"))
                && same_location(v, &dir)
        });
        *bytes = serde_json::to_vec(&response).ok()?;
    }
    Some(())
}

pub(super) fn form(b: &Binding, method: &str, rest: &str, phase: Phase<'_>) -> Option<super::Form> {
    use super::Form;
    let id = match method {
        "POST" => rest.strip_suffix("/reply")?,
        "DELETE" => rest,
        _ => return None,
    };
    if !identifier(id, "frm_") {
        return None;
    }
    let (body, encoded) = match phase {
        Phase::Request => return Some(Form::Pending),
        Phase::Dispatch(body, Some(dir)) => (body, dir),
        Phase::Response { status, bytes, .. } => {
            return (!(200..300).contains(&status) || status == 204 && bytes.is_empty())
                .then_some(Form::Pending);
        }
        _ => return None,
    };
    let query = format!("location%5Bdirectory%5D={encoded}");
    let (_, dir) = url::form_urlencoded::parse(query.as_bytes()).next()?;
    if !directory_allowed(b, &dir) || encoded.contains(['&', '#', '+']) {
        return None;
    }
    if method == "POST" {
        let payload: Value = serde_json::from_slice(body?).ok()?;
        if payload.as_object()?.len() != 1 || !payload["answer"].is_object() {
            return None;
        }
    } else if body.is_some() {
        return None;
    }
    let (status, detail) = sigma::lookup(&format!("/api/session/global/form/{id}?{query}"))?;
    if status == 404 && detail["_tag"] == "FormNotFoundError" && detail["id"] == id
        && same_location(&detail, &dir)
    {
        return Some(Form::Missing);
    }
    let item = &detail["data"];
    if status != 200 || item["id"] != id || item["sessionID"] != "global"
        || !same_location(item, &dir) || !same_location(&detail, &dir)
        || item["metadata"]["kind"] != "mcp-elicitation"
    {
        return None;
    }
    match item["state"]["status"].as_str()? {
        "pending" => Some(Form::Pending),
        "answered" | "cancelled" => Some(Form::Settled),
        _ => None,
    }
}

pub(super) fn fork_source(route: &str) -> Option<&str> {
    route
        .strip_prefix("/api/session/")?
        .strip_suffix("/fork")
        .filter(|s| valid_id(s))
}

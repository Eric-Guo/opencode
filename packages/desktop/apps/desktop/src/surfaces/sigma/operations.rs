//! The renderer names operations. The host chooses the service, HTTP verb, path,
//! location, credentials and response projection. No URL, headers or file paths cross in.
use super::{bridge::Lease, routes};
use crate::servers::sidecar::sigma;
use opencode_kit::client::access::Phase;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read},
    time::Duration,
};

mod persistence;
mod meeting;
type SendFrame<'a> = dyn FnMut(u16, &[u8], bool, Option<&str>) -> Option<()> + 'a;

#[derive(Deserialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Op {
    Bootstrap,
    Save,
    Stream,
    Sessions,
    Open,
    Create,
    Remove,
    Update,
    Import,
    Export,
    Fork,
    History,
    Active,
    Inbox,
    Queue,
    Cancel,
    Send,
    Stop,
    StopPrompt,
    Compact,
    Stage,
    Clear,
    Commit,
    Diff,
    Context,
    Usage,
    Models,
    DefaultModel,
    Providers,
    Agents,
    Skills,
    Agent,
    Model,
    Forms,
    GlobalForms,
    Answer,
    Dismiss,
    Permissions,
    Permit,
    Jobs,
    StopJob,
    Shells,
    Integrations,
    SearchProviders,
    Flags,
    Location,
    MeetingProject,
    MeetingProjects,
    MeetingSelectProject,
    MeetingRecordingStatus,
    MeetingRecordingStart,
    MeetingRecordingStop,
    MeetingRecordingRelease,
    MeetingRecordingTranscribe,
    MeetingListFiles,
    MeetingFindFiles,
    MeetingReadFile,
    MeetingUploadAudio,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Call {
    op: Op,
    session: Option<String>,
    item: Option<String>,
    #[serde(default)]
    query: Vec<(String, String)>,
    body: Option<Value>,
}

impl Call {
    pub fn bootstrap(&self) -> bool {
        self.op == Op::Bootstrap
    }

    pub(super) fn stop(&self) -> bool {
        matches!(self.op, Op::Stop | Op::StopPrompt | Op::MeetingRecordingStop)
    }

    pub(super) fn save(&self) -> bool {
        self.op == Op::Save
    }

    // Finish only writes already dispatched by this document. The departure
    // gate still rejects new operations other than profile saves.
    pub(super) fn finish_on_leave(&self) -> bool {
        matches!(
            self.op,
            Op::Save | Op::Create | Op::Agent | Op::Model | Op::Clear | Op::Send | Op::StopPrompt
                | Op::MeetingSelectProject | Op::MeetingRecordingStart | Op::MeetingRecordingStop
                | Op::MeetingRecordingRelease | Op::MeetingRecordingTranscribe
        )
    }

    // Keep capacity for the interrupt and its successor while cancelled reads unwind.
    pub(super) fn capacity(&self) -> usize {
        match self.op {
            Op::Stop | Op::StopPrompt | Op::MeetingRecordingStop => 8,
            Op::Send | Op::Bootstrap | Op::Save => 7,
            _ => 6,
        }
    }

    fn route(&self, lease: &Lease) -> Option<(&'static str, String)> {
        use Op::*;
        let id = self.session.as_deref().unwrap_or_default();
        let item = self.item.as_deref().unwrap_or_default();
        if !item.is_empty()
            && (item.len() > 256
                || !item
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
        {
            return None;
        }
        if id == "global" && matches!(self.op, Answer | Dismiss) {
            // The host supplies the only permitted directory in dispatch below.
        } else if !id.is_empty() && (!routes::valid_id(id) || !owned(lease, id)) {
            return None;
        }
        let base = format!("/api/session/{id}");
        let scoped =
            |method, suffix: &str| (!id.is_empty()).then(|| (method, format!("{base}{suffix}")));
        let endpoint = match self.op {
            Bootstrap | Save => return None,
            Stream => ("GET", "/api/event".into()),
            Sessions => ("GET", "/api/session".into()),
            Active => ("GET", "/api/session/active".into()),
            Create => {
                let body = self.body.as_ref()?;
                if body["agent"] != lease.agent || body["location"]["directory"] != lease.directory
                {
                    return None;
                }
                ("POST", "/api/session".into())
            }
            Import => {
                let body = self.body.as_ref()?;
                if body["info"]["agent"] != lease.agent
                    || body["location"]["directory"] != lease.directory
                {
                    return None;
                }
                ("POST", "/api/experimental/session/import".into())
            }
            Export | Usage if !id.is_empty() => (
                "GET",
                format!(
                    "/api/experimental/session/{id}/{}",
                    if self.op == Export {
                        "export"
                    } else {
                        "context/usage"
                    }
                ),
            ),
            Open => scoped("GET", "")?,
            Remove => scoped("DELETE", "")?,
            Update => {
                if !self
                    .body
                    .as_ref()?
                    .as_object()?
                    .keys()
                    .all(|k| matches!(k.as_str(), "title" | "archived"))
                {
                    return None;
                }
                scoped("PATCH", "")?
            }
            Fork => scoped("POST", "/fork")?,
            History => scoped("GET", "/message")?,
            Inbox => scoped("GET", "/inbox")?,
            Queue | Cancel if !item.is_empty() => scoped(
                if self.op == Queue { "PATCH" } else { "DELETE" },
                &format!("/inbox/{item}"),
            )?,
            Send => {
                let body = self.body.as_ref()?;
                if !body["id"].as_str().is_some_and(|v| v.starts_with("msg_"))
                    || body["files"].as_array().is_some_and(|files| {
                        files.iter().any(|file| {
                            !file["uri"]
                                .as_str()
                                .is_some_and(|uri| uri.starts_with("data:"))
                                || file["source"]["type"] == "uri"
                        })
                    })
                {
                    return None;
                }
                scoped("POST", "/prompt")?
            }
            Stop => scoped("POST", "/interrupt")?,
            StopPrompt if !id.is_empty() && item.starts_with("msg_") && self.body.is_none() => (
                "POST",
                format!("/api/experimental/session/{id}/inbox/{item}/stop"),
            ),
            Compact => scoped("POST", "/compact")?,
            Stage => scoped("POST", "/revert/stage")?,
            Clear => scoped("DELETE", "/revert")?,
            Commit => scoped("POST", "/revert/commit")?,
            Diff => scoped("GET", "/diff")?,
            Context => scoped("GET", "/context")?,
            Model => scoped("POST", "/model")?,
            Agent => scoped("POST", "/agent")?,
            Forms => scoped("GET", "/form")?,
            GlobalForms => ("GET", "/api/form".into()),
            Answer if !item.is_empty() => scoped("POST", &format!("/form/{item}/reply"))?,
            Dismiss if !item.is_empty() => scoped("DELETE", &format!("/form/{item}"))?,
            Permit if !item.is_empty() => scoped("POST", &format!("/permission/{item}/reply"))?,
            Jobs if !id.is_empty() => ("GET", "/api/experimental/job".into()),
            StopJob if routes::valid_id(item) && owned(lease, item) => {
                ("POST", format!("/api/experimental/job/{item}/cancel"))
            }
            Permissions => ("GET", "/api/permission/request".into()),
            Shells => ("GET", "/api/shell".into()),
            Models => ("GET", "/api/model".into()),
            DefaultModel => ("GET", "/api/model/default".into()),
            Providers => ("GET", "/api/provider".into()),
            Agents => ("GET", "/api/agent".into()),
            Skills if id.is_empty() && item.is_empty() && self.body.is_none() => (
                "GET",
                format!("/api/experimental/skill/agent/{}", lease.agent),
            ),
            Integrations => ("GET", "/api/integration".into()),
            SearchProviders => ("GET", "/api/websearch/provider".into()),
            Flags => ("GET", "/api/experimental/flag".into()),
            Location => ("GET", "/api/location".into()),
            _ => return None,
        };
        Some(endpoint)
    }
}

fn owned(lease: &Lease, id: &str) -> bool {
    routes::resolve(id) && routes::family(id) == Some(lease.agent)
}

pub(super) fn run(
    lease: &Lease,
    mut call: Call,
    current: &dyn Fn() -> bool,
    send: &mut SendFrame<'_>,
) -> Option<()> {
    use Op::*;
    if !current() {
        return None;
    }
    if matches!(call.op, MeetingProject | MeetingProjects | MeetingSelectProject) {
        return meeting::project(lease, call, current, send);
    }
    if matches!(call.op, MeetingRecordingStatus | MeetingRecordingStart | MeetingRecordingStop
        | MeetingRecordingRelease | MeetingRecordingTranscribe) {
        return meeting::recording(lease, call, current, send);
    }
    if matches!(call.op, MeetingListFiles | MeetingFindFiles | MeetingReadFile | MeetingUploadAudio) {
        return meeting::files(lease, call, current, send);
    }
    if matches!(call.op, Bootstrap | Save) {
        let Some(result) = persistence::access(lease, &call, current) else {
            if call.save() && current() {
                return send(500, br#"{"error":"Draft not saved"}"#, false, None);
            }
            return None;
        };
        return send(200, &serde_json::to_vec(&result).ok()?, false, None);
    }
    if call.op == Open {
        let id = call.session.as_deref().filter(|id| routes::valid_id(id))?;
        if let Some(agent) = routes::removed(id) {
            return if agent == lease.agent {
                missing(send, id)
            } else {
                None
            };
        }
        // On restart a deleted selection cannot be admitted into the live index.
        // Only reconcile the bound snapshot, and only on an exact service error.
        if !owned(lease, id) {
            let saved = persistence::access(lease, &call, current)?;
            if saved["entries"][routes::selection(lease.agent)] != id || !current() {
                return None;
            }
            let Some((status, result)) = sigma::lookup(&format!("/api/session/{id}")) else {
                return send(503, br#"{"error":"Service unavailable"}"#, false, None);
            };
            if !current() {
                return None;
            }
            if status == 404
                && result["_tag"] == "SessionNotFoundError"
                && result["sessionID"] == id
            {
                routes::retire_saved(lease.agent, id)?;
                return missing(send, id);
            }
            if status >= 500 {
                return send(503, br#"{"error":"Service unavailable"}"#, false, None);
            }
            return None;
        }
    }
    let (method, mut path) = call.route(lease)?;
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    if matches!(
        call.op,
        Models
            | DefaultModel
            | Providers
            | Agents
            | Skills
            | Integrations
            | Permissions
            | GlobalForms
            | Shells
            | SearchProviders
            | Flags
            | Location
    ) {
        query.append_pair("location[directory]", &lease.directory);
    }
    if call.op == Sessions {
        query.append_pair("directory", &lease.directory);
    }
    if call.op == Jobs {
        query.append_pair("sessionID", call.session.as_ref()?);
    }
    for (key, value) in &call.query {
        match (call.op, key.as_str()) {
            (History | Sessions | Inbox, "limit" | "order" | "cursor" | "type")
            | (Sessions, "search" | "archived")
            | (Diff, "messageID" | "context")
            | (Jobs, "kind" | "status")
            | (Models, "types") => {
                query.append_pair(key, value);
            }
            (Stop, "resume") if matches!(value.as_str(), "true" | "false") => {
                query.append_pair(key, value);
            }
            (Sessions, "parentID") if owned(lease, value) => {
                query.append_pair(key, value);
            }
            _ => return None,
        }
    }
    let query = query.finish();
    if !query.is_empty() {
        path.push('?');
        path.push_str(&query);
    }
    let directory = url::form_urlencoded::byte_serialize(lease.directory.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    if !routes::allows_request(method, &path, Phase::Request) {
        return None;
    }
    if call.op == Import
        && !routes::allows_request(method, &path, Phase::PrepareImport(call.body.as_mut()?))
    {
        return None;
    }
    let payload = match call.body {
        Some(v) if matches!(method, "POST" | "PATCH") => Some(serde_json::to_vec(&v).ok()?),
        None => None,
        _ => return None,
    };
    let body = payload.as_deref();
    let dispatch = Phase::Dispatch(body, Some(&directory));
    if !current() {
        return None;
    }
    if matches!(call.op, Answer | Dismiss) && call.session.as_deref() == Some("global") {
        let state = routes::global_form(method, &path, dispatch)?;
        if !current() {
            return None;
        }
        match state {
            routes::Form::Pending => (),
            routes::Form::Missing => return form_error(send, 404, call.item.as_deref()?),
            routes::Form::Settled => return form_error(send, 409, call.item.as_deref()?),
        }
    } else if !routes::allows_request(method, &path, dispatch) {
        return None;
    }
    let (origin, auth) = sigma::web_service()?;
    let url = format!("{origin}{path}");
    let http = net_trust::build_agent(
        net_trust::agent_config_for(origin)
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(if call.op == Stream {
                300
            } else {
                50
            })))
            .build(),
    );
    let mut request = ureq::http::Request::builder()
        .method(method)
        .uri(url)
        .header("Authorization", auth)
        .header("x-opencode-directory", directory)
        .header("Content-Type", "application/json")
        .body(body.unwrap_or_default())
        .ok()?;
    if call.op == Stream {
        request
            .headers_mut()
            .insert("accept", "text/event-stream".parse().ok()?);
    }
    if !current() {
        return None;
    }
    let Ok(mut response) = http.run(request) else {
        return send(503, br#"{"error":"Service unavailable"}"#, false, None);
    };
    let status = response.status().as_u16();
    if status == 200 && call.op == Stream {
        return stream(lease, response.body_mut().as_reader(), current, send);
    }
    if matches!(call.op, Answer | Dismiss) && matches!(status, 404 | 409) {
        // The renderer treats already-settled forms as success and drops their draft.
        let failure: Value = serde_json::from_slice(
            &net_trust::read_body_bytes_limited(response.body_mut(), 65536).ok()?,
        )
        .ok()?;
        let id = call.item.as_deref()?;
        if failure["id"] == id
            && current()
            && matches!(
                (status, failure["_tag"].as_str()),
                (404, Some("FormNotFoundError")) | (409, Some("FormAlreadySettledError"))
            )
        {
            return form_error(send, status, id);
        }
        return None;
    }
    if status == 404 && call.op == Open {
        let id = call.session.as_ref()?;
        let error: Value = serde_json::from_slice(
            &net_trust::read_body_bytes_limited(response.body_mut(), 65536).ok()?,
        )
        .ok()?;
        if error["_tag"] != "SessionNotFoundError" || error["sessionID"] != *id || !current() {
            return None;
        }
        routes::remove(id);
        return missing(send, id);
    }
    if !(200..300).contains(&status) {
        return send(status, br#"{"error":"Request failed"}"#, false, None);
    }
    let mut bytes = net_trust::read_body_bytes_limited(response.body_mut(), 32 << 20).ok()?;
    if !current()
        || !routes::allows_request(
            method,
            &path,
            Phase::Response {
                request: body,
                status,
                bytes: &mut bytes,
            },
        )
    {
        return None;
    }
    let mut target = call
        .session
        .as_deref()
        .filter(|id| *id != "global" && call.op != Remove)
        .map(str::to_owned);
    if !bytes.is_empty() && !matches!(call.op, Stop | StopPrompt) {
        let mut value: Value = serde_json::from_slice(&bytes).ok()?;
        let data = value.get_mut("data")?;
        match call.op {
            Sessions => data
                .as_array_mut()?
                .retain(|v| v["id"].as_str().and_then(routes::family) == Some(lease.agent)),
            Active => data
                .as_object_mut()?
                .retain(|id, _| routes::family(id) == Some(lease.agent)),
            Permissions | Jobs | GlobalForms => data.as_array_mut()?.retain(|v| {
                v["sessionID"].as_str().is_some_and(|id| {
                    (id == "global" && call.op == GlobalForms) || owned(lease, id)
                })
            }),
            Skills => {
                // The service checks the agent policy. A default allow rule must
                // not expose unrelated development skills in a managed tab.
                let grant = super::account::current()?;
                let skills = data.as_array_mut()?;
                skills.retain(|v| grant.skill.as_deref().is_some_and(|id| v["id"] == id));
                for skill in skills {
                    skill.as_object_mut()?.retain(|k, _| matches!(k.as_str(), "id" | "name"));
                }
            }
            Agents => {
                data.as_array_mut()?.retain(|v| v["id"] == lease.agent);
                for agent in data.as_array_mut()? {
                    agent.as_object_mut()?.retain(|k, _| {
                        matches!(k.as_str(), "id" | "name" | "model" | "mode" | "hidden")
                    });
                }
            }
            Models | DefaultModel | Providers => strip_settings(data),
            Integrations | Shells => *data = json!([]),
            Create | Import | Fork => target = Some(data["id"].as_str()?.into()),
            _ => (),
        }
        bytes = serde_json::to_vec(&value).ok()?;
    }
    if !current() {
        return None;
    }
    send(status, &bytes, false, target.as_deref())
}

fn missing(send: &mut SendFrame<'_>, id: &str) -> Option<()> {
    let error =
        json!({"_tag":"SessionNotFoundError","sessionID":id,"message":"Session unavailable"});
    send(404, &serde_json::to_vec(&error).ok()?, false, None)
}

fn form_error(send: &mut SendFrame<'_>, status: u16, id: &str) -> Option<()> {
    let tag = if status == 404 {
        "FormNotFoundError"
    } else {
        "FormAlreadySettledError"
    };
    let safe = json!({"_tag":tag,"id":id,"message":"Form closed"});
    send(status, &serde_json::to_vec(&safe).ok()?, false, None)
}

fn strip_settings(v: &mut Value) {
    match v {
        Value::Object(map) => {
            map.retain(|k, _| {
                !matches!(
                    k.as_str(),
                    "headers"
                        | "body"
                        | "settings"
                        | "options"
                        | "apiKey"
                        | "experimental"
                        | "credentials"
                )
            });
            map.values_mut().for_each(strip_settings);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_settings),
        _ => (),
    }
}

fn stream(
    lease: &Lease,
    source: impl Read,
    current: &dyn Fn() -> bool,
    send: &mut SendFrame<'_>,
) -> Option<()> {
    let mut reader = BufReader::new(source);
    let mut line = String::new();
    while current() {
        line.clear();
        let size = reader.by_ref().take(32 << 20).read_line(&mut line).ok()?;
        if size == 0 || size == 32 << 20 {
            break;
        }
        if line.starts_with(':') {
            send(200, line.as_bytes(), true, None)?;
            continue;
        }
        let Some(json) = line.strip_prefix("data: ") else {
            continue;
        };
        let event: Value = serde_json::from_str(json).ok()?;
        let ty = event["type"].as_str()?;
        let data = &event["data"];
        let id = data["sessionID"]
            .as_str()
            .or_else(|| data["form"]["sessionID"].as_str())
            .or_else(|| data["info"]["sessionID"].as_str())
            .or_else(|| data["request"]["sessionID"].as_str());
        if ty == "experimental.job.updated" {
            let job = &data["info"];
            if !id.is_some_and(|id| owned(lease, id)) {
                continue;
            }
            if let Some(child) = job["childSessionID"].as_str()
                && !owned(lease, child)
            {
                continue;
            }
            if !routes::visible_job(job) {
                continue;
            }
        }
        if event
            .get("location")
            .is_some_and(|v| v["directory"] != lease.directory || v.get("workspaceID").is_some())
        {
            continue;
        }
        let target = match id {
            Some("global")
                if event["location"]["directory"] == lease.directory
                    && routes::global_event(ty, data, &event["location"]) =>
            {
                None
            }
            Some(id) if routes::valid_id(id) && routes::family(id) == Some(lease.agent) => Some(id),
            Some(id) if ty == "session.created" && owned(lease, id) => Some(id),
            None if matches!(
                ty,
                "server.connected"
                    | "agent.updated"
                    | "model.updated"
                    | "provider.updated"
                    | "plugin.updated"
            ) =>
            {
                None
            }
            _ => continue,
        };
        if ty == "session.deleted"
            && let Some(id) = target
        {
            routes::remove(id);
        } else {
            send(200, line.as_bytes(), true, target)?;
        }
    }
    send(204, &[], false, None)
}

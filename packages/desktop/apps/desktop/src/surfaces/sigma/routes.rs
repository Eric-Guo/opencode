//! Credential-free launch policy, plus a process-local index of confirmed sessions.
//! Never infer authorization from a tab id, launch argument, directory or loopback URL.
mod conversation;
mod jobs;
use super::{account::Grant, boundary};
use crate::servers::sidecar::sigma;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const POLICY: &str = "Locked · Check desktop tab policy";
const SCOPE: &str = "Locked · Verify agent history and directory";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    desktop_tabs: Vec<Tab>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Tab {
    id: String,
    label: String,
    title: String,
    #[serde(rename = "type")]
    kind: Option<String>,
    local_agent: Option<String>,
    html: Option<String>,
    url: Option<String>,
    partition: Option<String>,
    #[serde(default)]
    skip_display: bool,
    #[serde(default)]
    release_when_lost_focus: bool,
    welcome_text: Option<String>,
    suggested_questions: Option<Vec<String>>,
    storage_keys: Option<StorageKeys>,
}
#[derive(serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StorageKeys {
    #[serde(rename = "sessionID")]
    session_id: String,
    session_directory: String,
    prompt_draft: String,
}

#[derive(Clone, PartialEq)]
struct Target {
    session: String,
    directory: PathBuf,
    agent: &'static str,
    parent: Option<String>,
}
pub(super) struct Verified {
    target: Target,
    owner: Option<Target>,
}
// Never reuse an ID within this process. A successful delete must
// outlive every outstanding read, including proofs waiting in other windows.
#[derive(Default)]
struct Index {
    active: Vec<Target>,
    removed: std::collections::HashMap<Box<str>, &'static str>,
}

impl Index {
    fn deleted(&self, t: &Target) -> bool {
        self.removed.contains_key(t.session.as_str())
            || t.parent.as_deref().is_some_and(|id| self.removed.contains_key(id))
    }

    fn remove(&mut self, id: &str) -> Option<&'static str> {
        let target = self.active.iter().find(|t| t.session == id)?;
        let agent = match &target.parent {
            Some(parent) => self.active.iter().find(|t| &t.session == parent)?.agent,
            None => target.agent,
        };
        self.removed.insert(id.into(), agent);
        self.active.retain(|t| {
            if t.parent.as_deref() == Some(id) {
                self.removed.insert(t.session.as_str().into(), agent);
                return false;
            }
            t.session != id
        });
        Some(agent)
    }
}

struct Binding {
    tabs: Vec<Tab>,
    root: PathBuf,
    targets: std::sync::RwLock<Index>,
}
static ROUTES: OnceLock<Binding> = OnceLock::new();

// Preserve strings, replace comments with whitespace and accept trailing commas only.
fn jsonc(src: &str) -> Option<String> {
    enum Mode {
        Data,
        Text,
        Escape,
        Line,
        Block,
    }
    let mut mode = Mode::Data;
    let mut chars = src.trim_start_matches('\u{feff}').chars().peekable();
    let mut out = String::with_capacity(src.len());
    let mut comma = None;
    while let Some(c) = chars.next() {
        match mode {
            Mode::Data if c == '/' => {
                mode = match chars.next()? {
                    '/' => Mode::Line,
                    '*' => Mode::Block,
                    _ => return None,
                };
                out.push(' ');
                continue;
            }
            Mode::Line if c == '\n' || c == '\r' => mode = Mode::Data,
            Mode::Line => continue,
            Mode::Block => {
                if c == '*' && chars.next_if_eq(&'/').is_some() {
                    mode = Mode::Data
                }
                continue;
            }
            Mode::Escape => mode = Mode::Text,
            Mode::Text if c == '\\' => mode = Mode::Escape,
            Mode::Text if c == '"' => mode = Mode::Data,
            Mode::Text => (),
            Mode::Data if !c.is_ascii_whitespace() => {
                if let Some(n) = comma.take()
                    && matches!(c, ']' | '}')
                {
                    out.truncate(n);
                }
                if c == ',' {
                    if matches!(out.trim_end().chars().last(), Some('[' | '{' | ',')) {
                        return None;
                    }
                    comma = Some(out.len());
                }
                if c == '"' {
                    mode = Mode::Text
                }
            }
            _ => (),
        }
        out.push(c);
    }
    matches!(mode, Mode::Data | Mode::Line).then_some(out)
}

fn tabs() -> Option<Vec<Tab>> {
    for key in [
        "--sigma-managed",
        "--sigma-directory",
        "--sigma-bi",
        "--session",
        "--sigma-session",
        "--sigma-fixture",
    ] {
        if std::env::args()
            .filter(|v| v == key || v.strip_prefix(key).is_some_and(|x| x.starts_with('=')))
            .count()
            > 1
        {
            return None;
        }
    }
    let file = PathBuf::from(std::env::var_os("SIGMA_TAB_POLICY")?);
    if file.canonicalize().ok()? != file
        || !file.is_file()
        || file.metadata().ok()?.len() > 512 * 1024
    {
        return None;
    }
    let list = serde_json::from_str::<Policy>(&jsonc(&std::fs::read_to_string(file).ok()?)?)
        .ok()?
        .desktop_tabs;
    if list.len() > 64 || !list.iter().any(|t| t.id == "opencode" && !t.skip_display) {
        return None;
    }
    for (i, t) in list.iter().enumerate() {
        if t.id.trim().is_empty()
            || t.title.trim().is_empty()
            || t.label.trim().is_empty()
            || list[..i].iter().any(|other| other.id == t.id)
        {
            return None;
        }
        let kind = if t.id == "opencode" {
            "primary"
        } else if t.url.is_some() {
            "web"
        } else {
            "local"
        };
        if t.kind.as_deref().is_some_and(|v| v != kind) {
            return None;
        }
        match kind {
            "primary" if t.html.is_some() || t.url.is_some() || t.partition.is_some() => {
                return None;
            }
            "local" if t.html.as_deref().is_none_or(str::is_empty) || t.partition.is_some() => {
                return None;
            }
            "web"
                if t.html.is_some()
                    || t.partition.as_deref().is_none_or(str::is_empty)
                    || t.url.as_ref().is_none_or(|v| url::Url::parse(v).is_err()) =>
            {
                return None;
            }
            _ => (),
        }
        if matches!(t.id.as_str(), "7777" | "cybros-bi")
            && (kind != "local" || t.local_agent.as_ref() != Some(&t.id))
        {
            return None;
        }
    }
    Some(list)
}

pub(super) fn meeting_requested(tabs: &[Tab]) -> bool {
    tabs.iter().any(|t| {
        t.id == "plm-meeting"
            && !t.skip_display
            && t.kind.as_deref() == Some("local")
            && t.local_agent.as_deref() == Some("plm-meeting")
            && t.html.as_deref() == Some("sigma-agents/plm-meeting.html")
            && t.release_when_lost_focus
            && t.welcome_text.as_deref().is_some_and(|s| !s.trim().is_empty())
            && t.storage_keys.as_ref().is_some_and(|keys| {
                keys.session_id == "opencode.plm-meeting.session.id"
                    && keys.session_directory == "opencode.plm-meeting.session.directory"
                    && keys.prompt_draft == "opencode.plm-meeting.prompt.draft"
            })
    })
}

pub(super) fn policy() -> Result<Vec<Tab>, &'static str> {
    tabs().ok_or(POLICY)
}
pub(super) fn initialize(g: &Grant, tabs: Vec<Tab>) -> Result<(), &'static str> {
    let root = g.scope.join("e/work");
    if !clean(&root)
        || crate::arg("--sigma-directory").is_some_and(|d| Path::new(&d) != root.join("7777"))
    {
        return Err(SCOPE);
    }
    let b = Binding {
        root,
        tabs,
        targets: Default::default(),
    };
    // Cursor progress is independent of visibility. Keep cold boot bounded, even
    // for a service with no visible history. A link or receipt can resolve directly.
    let mut path = "/api/session".to_owned();
    let deadline = Instant::now() + Duration::from_secs(2);
    for page in 0..4 {
        if !g.current() || !boundary::matches(g) || sigma::origin() != Some(g.origin.as_str()) {
            return Err(SCOPE);
        }
        let Some(list) = sigma::history(&path) else {
            if page == 0 {
                return Err(SCOPE);
            }
            break;
        };
        let rows = list["data"].as_array().ok_or(SCOPE)?;
        for row in rows {
            if row["time"]["archived"].is_null() {
                b.adopt(row);
            }
        }
        if !b.targets.read().map_err(|_| SCOPE)?.active.is_empty() || Instant::now() >= deadline {
            break;
        }
        let Some(cursor) = list["cursor"]["next"].as_str().filter(|v| !v.is_empty()) else {
            break;
        };
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("cursor", cursor)
            .finish();
        let next = format!("/api/session?{query}");
        if next == path {
            break;
        }
        path = next;
    }
    // Resolve optional fixture shortcuts during the bounded boot scan. A tab
    // press must never block the window on network I/O or adopt a child as a root.
    for key in ["--sigma-session", "--sigma-bi"] {
        if Instant::now() < deadline
            && let Some(id) = crate::arg(key)
            && valid_id(&id) && b.get(&id).is_none()
            && let Ok(row) = b.metadata(&id, g)
        {
            b.adopt(&row);
        }
    }
    let permitted = |id: &str| b.lookup(id, g).is_ok_and(|t| t.is_some());
    let links = std::env::args()
        .filter(|s| s.starts_with("opencode-local://"))
        .count();
    if links > 1
        || links > 0 && crate::arg("--session").is_some()
        || std::env::args().any(|v| v.contains("://") && v != g.origin && !safe_link(&v, permitted))
        || crate::arg("--session").is_some_and(|id| !permitted(&id))
        || !g.current()
        || !sigma::bound()
    {
        return Err(SCOPE);
    }
    ROUTES.set(b).map_err(|_| SCOPE)
}

fn safe_link(url: &str, permitted: impl FnOnce(&str) -> bool) -> bool {
    url == "opencode-local://new-window"
        || url
            .strip_prefix("opencode-local://session?id=")
            .is_some_and(permitted)
}

pub(super) fn resolve(id: &str) -> bool {
    boundary::live()
        && ROUTES
            .get()
            .is_some_and(|b| b.resolve(id).is_ok_and(|v| v.is_some()))
}

pub(super) fn draft_allowed(agent: &str, directory: &str) -> bool {
    ROUTES
        .get()
        .is_some_and(|b| b.scope(agent, Path::new(directory)).is_some())
}

fn clean(dir: &Path) -> bool {
    dir.is_dir() && dir.canonicalize().as_deref().ok() == Some(dir)
}
fn visible(t: &Tab) -> bool {
    !t.skip_display && (t.id != "plm-meeting" || sigma::meeting_available())
}
pub(super) fn menu() -> Vec<&'static str> {
    ROUTES
        .get()
        .into_iter()
        .flat_map(|b| &b.tabs)
        .filter(|t| visible(t) && sigma::identity::authorized(&t.id))
        .map(|t| t.id.as_str())
        .collect()
}
fn tab(id: &str) -> Option<&'static Tab> {
    ROUTES.get()?.tabs.iter().find(|t| t.id == id)
}
pub(super) fn label(id: &str) -> Option<&'static str> {
    Some(&tab(id)?.label)
}
pub(super) fn settings(id: &str) -> Option<Value> {
    let t = tab(id)?;
    Some(serde_json::json!({
        "localAgent": id, "welcomeText": t.welcome_text, "suggestedQuestions": t.suggested_questions,
        "storageKeys": t.storage_keys, "releaseWhenLostFocus": t.release_when_lost_focus
    }))
}

use opencode_kit::client::access::Phase;
use serde_json::Value;

pub(super) fn valid_id(id: &str) -> bool {
    id.starts_with("ses_")
        && id.len() > 4
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
impl Binding {
    fn scope(&self, name: &str, dir: &Path) -> Option<&'static str> {
        let (agent, tab) = match name {
            "7777" if dir == self.root.join("7777") => ("7777", "7777"),
            "cybros-bi" if dir == self.root.join("BI") => ("cybros-bi", "cybros-bi"),
            "plm-meeting" if dir == self.root.join("agent-plm-meeting") => ("plm-meeting", "plm-meeting"),
            "build" if dir.starts_with(&self.root) && dir != self.root.join("BI")
                && !dir.starts_with(self.root.join("agent-plm-meeting")) => {
                ("build", "opencode")
            }
            _ => return None,
        };
        (self.tabs.iter().any(|t| t.id == tab && visible(t)) && sigma::identity::authorized(agent) && clean(dir))
            .then_some(agent)
    }
    fn confirmed(&self, row: &Value) -> Option<Target> {
        let directory = PathBuf::from(row["location"]["directory"].as_str()?);
        if !row["parentID"].is_null() || row["location"].get("workspaceID").is_some() {
            return None;
        }
        let agent = self.scope(row["agent"].as_str()?, &directory)?;
        let session = row["id"].as_str()?;
        valid_id(session).then(|| Target {
            agent,
            directory,
            session: session.into(),
            parent: None,
        })
    }
    // Only rows supplied by the authenticated service may extend the index.
    fn adopt(&self, row: &Value) -> Option<Target> {
        let target = self.confirmed(row)?;
        self.install(Verified { target, owner: None })
    }
    fn install(&self, verified: Verified) -> Option<Target> {
        let mut index = self.targets.write().ok()?;
        if index.deleted(&verified.target) { return None; }
        if index.active.len() >= 8192 { return None; }
        let rows = &mut index.active;
        let target = verified.target;
        if let Some(owner) = verified.owner {
            if let Some(old) = rows.iter().find(|t| t.session == owner.session) {
                if *old != owner { return None; }
            } else {
                rows.push(owner);
            }
        }
        if let Some(old) = rows.iter().find(|t| t.session == target.session) {
            return (*old == target).then_some(target);
        }
        rows.push(target.clone());
        Some(target)
    }
    fn check(&self, row: &Value, grant: &Grant) -> Result<Option<Verified>, ()> {
        if !row["id"].as_str().is_some_and(valid_id)
            || row["agent"].as_str().is_none_or(str::is_empty)
            || row["location"]["directory"].as_str().is_none_or(str::is_empty)
        {
            return Err(());
        }
        if row["parentID"].is_null() {
            return Ok(self.confirmed(row).map(|target| Verified { target, owner: None }));
        }
        jobs::child(self, row, grant)
    }
    // A failed read is different from a proven policy exclusion. In particular
    // the former must not synthesize an idle execution or a missing receipt.
    fn lookup(&self, id: &str, grant: &Grant) -> Result<Option<Target>, ()> {
        if !valid_id(id) {
            return Err(());
        }
        if let Some(t) = self.indexed(id) {
            return Ok((!self.withdrawn(&t)).then_some(t));
        }
        self.refresh(id, grant)
    }
    fn refresh(&self, id: &str, grant: &Grant) -> Result<Option<Target>, ()> {
        if !valid_id(id) {
            return Err(());
        }
        if self.targets.read().map_err(|_| ())?.removed.contains_key(id) { return Ok(None); }
        let row = self.metadata(id, grant)?;
        let proof = self.check(&row, grant)?;
        if !grant.current() || !boundary::matches(grant) || !boundary::permitted() { return Err(()); }
        let target = proof.map(|p| self.install(p).ok_or(())).transpose()?;
        if target.is_none() {
            // A peer's active list can still contain running Meeting sessions.
            // Keep their verified family for routing without admitting the read.
            self.targets.write().map_err(|_| ())?.active.retain(|v| {
                (v.session != id && v.parent.as_deref() != Some(id)) || self.withdrawn(v)
            });
        }
        Ok(target)
    }
    fn read(&self, path: &str, grant: &Grant) -> Result<Value, ()> {
        let current = || {
            grant.current()
                && boundary::matches(grant)
                && sigma::origin() == Some(grant.origin.as_str())
                && boundary::permitted()
        };
        if !current() {
            return Err(());
        }
        let reply = sigma::history(path).ok_or(())?;
        current().then_some(reply).ok_or(())
    }
    fn metadata(&self, id: &str, grant: &Grant) -> Result<Value, ()> {
        let reply = self.read(&format!("/api/session/{id}"), grant)?;
        let row = &reply["data"];
        if row["id"] != id
            || row["location"]["directory"].as_str().is_none_or(str::is_empty)
            || row["agent"].as_str().is_none_or(str::is_empty)
        {
            return Err(());
        }
        Ok(row.clone())
    }
    fn resolve(&self, id: &str) -> Result<Option<Target>, ()> {
        self.lookup(id, super::account::current().ok_or(())?)
    }
    fn withdrawn(&self, t: &Target) -> bool {
        !sigma::meeting_available() && t.directory == self.root.join("agent-plm-meeting")
    }
    fn get(&self, id: &str) -> Option<Target> {
        self.indexed(id).filter(|t| !self.withdrawn(t))
    }
    fn indexed(&self, id: &str) -> Option<Target> {
        self.targets
            .read()
            .ok()?
            .active.iter()
            .find(|t| t.session == id)
            .cloned()
    }
    fn available(&self, id: &str) -> bool {
        self.targets.read().is_ok_and(|index| {
            !index.removed.contains_key(id) && !index.active.iter().any(|t| t.session == id)
        })
    }
    fn creating(&self, body: &Value) -> bool {
        let Some(path) = body["location"]["directory"].as_str() else {
            return false;
        };
        let Some(agent) = self.scope(body["agent"].as_str().unwrap_or("build"), Path::new(path))
        else {
            return false;
        };
        if body.get("id").is_some()
            && body["id"]
                .as_str()
                .is_none_or(|s| !valid_id(s) || !self.available(s))
        {
            return false;
        }
        body.as_object().is_some_and(|m| {
            m.keys()
                .all(|k| matches!(k.as_str(), "id" | "location" | "agent" | "model" | "title"))
        }) && body["location"].as_object().is_some_and(|m| m.len() == 1)
            && body.get("agent").is_none_or(|v| v == agent)
    }
}
pub(super) fn draft(name: &str) -> Option<String> {
    let b = ROUTES.get()?;
    let dir = match name {
        "7777" => b.root.join("7777"),
        "cybros-bi" => b.root.join("BI"),
        "plm-meeting" => b.root.join("agent-plm-meeting"),
        "build" => b.root.clone(),
        _ => return None,
    };
    b.scope(name, &dir)?;
    Some(dir.to_str()?.to_owned())
}
pub(super) fn family(id: &str) -> Option<&'static str> {
    let b = ROUTES.get()?;
    let t = b.indexed(id)?;
    match t.parent {
        Some(parent) => Some(b.indexed(&parent)?.agent),
        None => Some(t.agent),
    }
}

fn consistent(value: &Value, t: &Target) -> bool {
    match value {
        Value::Object(map) => map.iter().all(|(k, v)| match k.as_str() {
            "agent" | "agentID" => v == t.agent,
            "sessionID" | "sessionId" => v == &t.session,
            "directory" => v.as_str() == t.directory.to_str(),
            "workspaceID" => false,
            _ => consistent(v, t),
        }),
        Value::Array(list) => list.iter().all(|v| consistent(v, t)),
        _ => true,
    }
}

fn observe(
    b: &Binding,
    method: &str,
    route: &str,
    request: Option<&[u8]>,
    bytes: &mut Vec<u8>,
) -> Option<()> {
    if route == "/api/session" && method == "POST" {
        let intent: Value = serde_json::from_slice(request?).ok()?;
        let response: Value = serde_json::from_slice(bytes).ok()?;
        let t = b.confirmed(response.get("data").unwrap_or(&response))?;
        if intent.get("id").is_some_and(|id| id != &t.session)
            || intent["agent"].as_str().unwrap_or("build") != t.agent
            || intent["location"]["directory"].as_str() != t.directory.to_str()
        {
            return None;
        }
        let mut index = b.targets.write().ok()?;
        if index.deleted(&t) { return None; }
        if index.active.len() >= 8192 { return None; }
        let rows = &mut index.active;
        if let Some(old) = rows.iter().find(|v| v.session == t.session) {
            return (*old == t).then_some(());
        }
        rows.insert(0, t);
    }
    if method == "GET" && route == "/api/session/active" {
        let mut response: Value = serde_json::from_slice(bytes).ok()?;
        let data = response["data"].as_object_mut()?;
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut allowed = serde_json::Map::new();
        for (id, state) in std::mem::take(data) {
            if state["type"] != "running" || Instant::now() >= deadline {
                return None;
            }
            if b.refresh(&id, super::account::current()?).ok()?.is_some() {
                allowed.insert(id, state);
            }
        }
        *data = allowed;
        *bytes = serde_json::to_vec(&response).ok()?;
        return Some(());
    }
    if method == "GET" && let Some((_, rest)) = route.split_once("/session/")
        && let Some(id) = rest.split('/').next().filter(|id| valid_id(id))
    {
        // Nested reads (especially message pages) can finish after the
        // session or its parent was removed. Never resolve again on receipt.
        let bound = b.get(id)?;
        if rest != id { return Some(()); }
        let response: Value = serde_json::from_slice(bytes).ok()?;
        let observed = b.check(&response["data"], super::account::current()?).ok()??.target;
        if observed != bound || b.get(id).as_ref() != Some(&observed) {
            return None;
        }
    }
    if route == "/api/session" && method == "GET" {
        let mut response: Value = serde_json::from_slice(bytes).ok()?;
        let data = response["data"].as_array_mut()?;
        let mut allowed = Vec::with_capacity(data.len());
        let grant = super::account::current()?;
        for row in std::mem::take(data) {
            if let Some(proof) = b.check(&row, grant).ok()? && b.install(proof).is_some() {
                allowed.push(row);
            }
        }
        *data = allowed;
        *bytes = serde_json::to_vec(&response).ok()?;
    }
    if method == "DELETE"
        && let Some(id) = route.strip_prefix("/api/session/")
        && valid_id(id)
    {
        remove(id);
    }
    Some(())
}

pub(super) enum Form { Pending, Missing, Settled }

pub(super) fn global_form(method: &str, path: &str, phase: Phase<'_>) -> Option<Form> {
    let rest = path.strip_prefix("/api/session/global/form/")?;
    conversation::form(ROUTES.get()?, method, rest, phase)
}

pub(super) fn allows_request(method: &str, path: &str, phase: Phase<'_>) -> bool {
    let Some(b) = ROUTES.get() else { return false };
    let route = path.split('?').next().unwrap_or_default();
    if !route.starts_with('/')
        || route.starts_with("//")
        || route.contains("..")
        || route.contains('\\')
    {
        return false;
    }
    if route == "/api/session/active" && (method != "GET" || path != route) {
        return false;
    }
    if route.starts_with("/api/experimental/job") {
        return jobs::allow(b, method, route, path, phase).is_some();
    }
    if route == "/api/form" {
        return method == "GET" && conversation::list(b, path, phase).is_some();
    }
    if let Some(rest) = route.strip_prefix("/api/session/global/form/") {
        return route == path && matches!(conversation::form(b, method, rest, phase), Some(Form::Pending));
    }
    if route == "/api/experimental/session/import" || route.ends_with("/fork") {
        if method != "POST" || route != path { return false; }
        let source = conversation::fork_source(route);
        return (source.is_some() || route == "/api/experimental/session/import")
            && conversation::transfer(b, source, phase).is_some();
    }
    if let Phase::Response {
        status,
        request,
        bytes,
    } = phase
    {
        // A completed delete or an admitted message is authoritative. A second metadata
        // fetch could fail after the effect, incorrectly making the receipt ambiguous.
        return !(200..300).contains(&status)
            || observe(b, method, route, request, bytes).is_some();
    }
    if route == "/api/session/active" {
        return true;
    }
    if route == "/api/session" && method == "POST" {
        return match phase {
            Phase::Dispatch(body, _) => body
                .and_then(|v| serde_json::from_slice(v).ok())
                .is_some_and(|v| b.creating(&v)),
            _ => true,
        };
    }
    if route.contains('%') && route.starts_with("/api/session")
    {
        return false;
    }
    let Some((_, rest)) = route.split_once("/session/") else {
        return true;
    };
    let id = rest.split('/').next().unwrap_or_default();
    let Ok(Some(t)) = b.resolve(id) else {
        return false;
    };
    if t.parent.is_some() {
        return matches!(method, "GET" | "HEAD") && !matches!(phase, Phase::Choice(_))
            && (!matches!(phase, Phase::Dispatch(..)) || super::account::current().is_some_and(|g| {
                b.refresh(id, g).is_ok_and(|v| v.as_ref() == Some(&t))
            }));
    }
    if let Phase::Choice(agent) = phase {
        return agent.is_none_or(|v| v == t.agent);
    }
    if matches!(method, "GET" | "HEAD") {
        return true;
    }
    let Phase::Dispatch(body, _) = phase else {
        return true;
    };
    if let Some(bytes) = body
        && !bytes.is_empty()
    {
        let Ok(v) = serde_json::from_slice::<Value>(bytes) else {
            return false;
        };
        if !consistent(&v, &t) || route.ends_with("/agent") && v["agent"] != t.agent {
            return false;
        }
    } else if route.ends_with("/agent") {
        return false;
    }
    clean(&t.directory) && sigma::verify_target(id, t.agent, &t.directory) && boundary::live()
}

pub(super) fn removed(id: &str) -> Option<&'static str> {
    ROUTES.get()?.targets.read().ok()?.removed.get(id).copied()
}

pub(super) fn remove(id: &str) {
    let Some(b) = ROUTES.get() else { return };
    let agent = b.targets.write().ok().and_then(|mut rows| rows.remove(id));
    // Only the first authenticated observation fans out. A tombstone can
    // identify the audience of a deletion, never authorize a session read.
    if let Some(agent) = agent {
        boundary::deleted(agent, id);
    }
}

// A fresh process has no active row for a deleted saved selection. Reserve its
// ID after the scoped service check so replayed pages and imports cannot reuse it.
pub(super) fn retire_saved(agent: &'static str, id: &str) -> Option<()> {
    let mut rows = ROUTES.get()?.targets.write().ok()?;
    if rows.active.iter().any(|t| t.session == id) { return None; }
    let owner = rows.removed.entry(id.into()).or_insert(agent);
    (*owner == agent).then_some(())
}

pub(super) fn selection(agent: &str) -> &'static str {
    tab(agent).and_then(|t| t.storage_keys.as_ref())
        .map_or("opencode.7777.session.id", |keys| &keys.session_id)
}

pub(super) fn visible_job(job: &Value) -> bool {
    ROUTES.get().is_some_and(|b| jobs::visible(b, job))
}

pub(super) fn global_event(ty: &str, data: &Value, location: &Value) -> bool {
    let mut scoped = data.clone();
    scoped["eventLocation"] = location.clone();
    ROUTES.get().is_some_and(|b| conversation::global_event(b, ty, &scoped))
}

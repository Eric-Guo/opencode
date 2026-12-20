//! Read and merge only supported options. All service clients, paths and RPC payloads stay here.
use super::{App, El, Pal, Tx, WINDOW, account, boundary, settings_open};
use crate::servers::sidecar::sigma;
use opencode_desktop_tab_rs::{OptionId, Setting};
use opencode_kit::{async_task::block_on_fast, client::Server};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

static WRITES: Mutex<()> = Mutex::new(());
static CHANGE: AtomicU64 = AtomicU64::new(1);
const ERROR: &str = "Settings unavailable · Refresh to retry";
const STALE: &str = "Settings changed · Refresh to review before saving";
const READY: &str = "User preferences   /   7777 project   ·   Changes save immediately";
type Result<T> = std::result::Result<T, &'static str>;

pub(crate) fn conversation_detail() -> session_view::detail::Detail {
    use session_view::detail::{Activity, Category, Detail, Placement};
    let mut detail = Detail::default();
    for category in [Category::Thinking, Category::Tools] {
        detail.set(category, Activity { placement: Placement::Separate, expanded: false });
    }
    detail
}

#[derive(Default)]
pub(super) struct Page {
    rows: Vec<Setting>,
    status: &'static str,
    seen: u64,
    work: Option<Arc<AtomicBool>>,
}
impl Page {
    pub(super) fn close(&mut self) {
        if let Some(job) = self.work.take() {
            job.store(false, Ordering::Release)
        }
        *self = Self::default();
    }
}
pub(crate) fn invalidate() {
    CHANGE.fetch_add(1, Ordering::AcqRel);
    crate::windows::wake_all_windows();
}
pub(super) fn tick(s: &mut App, tx: &mut Tx) {
    let state = &s.kernel.slots.untracked(&WINDOW).prefs;
    if !settings_open(s) {
        if state.seen != 0 {
            s.kernel.slots.get_mut(&WINDOW).prefs.close();
        }
        return;
    }
    if tx.focused().is_none() || tx.focused() == Some("prompt") {
        s.composer.focused = false;
        tx.focus("sigma-refresh", true);
    }
    if state.work.is_none() && state.seen != CHANGE.load(Ordering::Acquire) {
        start(s, None)
    }
}

pub(super) fn view(s: &App, p: &Pal) -> El {
    let page = &s.kernel.slots.get(&WINDOW).prefs;
    let seen = page.seen;
    opencode_desktop_tab_rs::settings(p, super::chinese(), &page.rows, page.status, |id, btn| {
        btn.on_press(move |s: &mut App, _: &mut Tx| {
            let page = &s.kernel.slots.get(&WINDOW).prefs;
            if settings_open(s) && page.seen == seen && page.work.is_none() {
                start(s, id)
            }
        })
    })
}

fn start(s: &mut App, id: Option<OptionId>) {
    if !boundary::live() {
        return;
    }
    let Some(app) = s.app_handle() else { return };
    let page = &mut s.kernel.slots.get_mut(&WINDOW).prefs;
    let job = Arc::new(AtomicBool::new(true));
    let selection = id
        .and_then(|v| page.rows.iter().position(|r| r.id == v))
        .map(|i| page.rows.remove(i));
    if id.is_some() && selection.is_none() {
        return;
    }
    let rev = CHANGE.load(Ordering::Acquire);
    page.seen = rev;
    page.work = Some(job.clone());
    page.rows.clear();
    page.status = "Updating…";
    std::thread::spawn(move || {
        let answer = request(selection, &job);
        app.update_if(move |s, tx| {
            if !job.load(Ordering::Acquire) || !boundary::live() || !settings_open(s) {
                return false;
            }
            let page = &mut s.kernel.slots.get_mut(&WINDOW).prefs;
            page.work = None;
            match answer {
                Ok((rows, revision)) => {
                    page.rows = rows;
                    page.seen = revision;
                    page.status = READY;
                }
                Err(why) => {
                    page.seen = CHANGE.load(Ordering::Acquire);
                    page.status = why
                }
            }
            crate::windows::wake_all_windows();
            tx.instant();
            true
        });
        app.wake();
    });
}

fn request(edit: Option<Setting>, job: &AtomicBool) -> Result<(Vec<Setting>, u64)> {
    let _guard = WRITES.lock().map_err(|_| ERROR)?;
    if !job.load(Ordering::Acquire) || !boundary::live() {
        return Err(ERROR);
    }
    let root = account::current().ok_or(ERROR)?.scope.join("e");
    let project = root.join("work/7777");
    if project.canonicalize().ok().as_ref() != Some(&project) {
        return Err(ERROR);
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("location[directory]", project.to_str().ok_or(ERROR)?)
        .finish();
    let server = Server::new(sigma::origin().ok_or(ERROR)?);
    let mut revision = CHANGE.load(Ordering::Acquire);
    let mut rows = load(&server, &root, &query)?;
    if let Some(want) = edit {
        let found = rows.iter().find(|r| r.id == want.id).ok_or(ERROR)?;
        if found.saved != want.saved || found.effective != want.effective || found.next != want.next
        {
            return Err(STALE);
        }
        let next = want.next.ok_or(ERROR)?;
        if !job.load(Ordering::Acquire) || !boundary::live() {
            return Err(ERROR);
        }
        use OptionId::*;
        match want.id {
            Proxy => sigma::proxy::select(&root, &next).map_err(|_| ERROR)?,
            Nexus => {
                let path = root.join("nexus-status");
                if next == "Show" {
                    std::fs::OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .open(path)
                        .map_err(|_| ERROR)?;
                } else {
                    fs::remove_file(path).map_err(|_| ERROR)?
                }
            }
            Speech => {
                let model = (next != "Default").then_some(next);
                block_on_fast(server.write(
                    "POST",
                    "/api/rpc/thape.transcription/set",
                    Some(json!({"input":{"model":model}})),
                ))
                .map_err(|_| ERROR)?;
            }
            _ => {
                let body = match want.id {
                    Image => {
                        json!({"experimental":{"image_generate":(next!="Default").then(||json!({"model":next}))}})
                    }
                    Search => {
                        json!({"websearch":if next=="Off"{json!(false)}else{json!({"provider":next})}})
                    }
                    Fetch => json!({"experimental":{"webfetch":{"provider":next}}}),
                    _ => return Err(ERROR),
                };
                block_on_fast(server.write(
                    "PATCH",
                    &format!("/api/experimental/config?target=user&{query}"),
                    Some(body),
                ))
                .map_err(|_| ERROR)?;
            }
        }
        revision = CHANGE.fetch_add(1, Ordering::AcqRel) + 1;
        rows = load(&server, &root, &query)?;
    }
    Ok((rows, revision))
}

fn name(s: &str) -> Option<&str> {
    (!s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._/#:".contains(&c)))
    .then_some(s)
}
fn row(id: OptionId, saved: &str, effective: &str, choices: &[String]) -> Setting {
    let next = choices.iter().position(|x| x == saved).map_or(
        usize::from(id == OptionId::Image && saved == "Unset" && choices.len() > 1),
        |i| (i + 1) % choices.len().max(1),
    );
    Setting {
        id,
        saved: saved.into(),
        effective: effective.into(),
        next: choices.get(next).filter(|x| x.as_str() != saved).cloned(),
    }
}
fn selected(value: &Value) -> String {
    if value == true || value.as_object().is_some_and(|v| v.is_empty()) {
        return "Automatic".into();
    }
    if value == false {
        return "Off".into();
    }
    if value.is_null() {
        return "Default".into();
    }
    let model = &value["model"];
    if let (Some(provider), Some(id)) = (model["providerID"].as_str(), model["model"].as_str()) {
        let variant = model["variant"]
            .as_str()
            .map(|v| format!("#{v}"))
            .unwrap_or_default();
        return name(&format!("{provider}/{id}{variant}"))
            .unwrap_or("Unknown")
            .into();
    }
    value["provider"]
        .as_str()
        .or_else(|| model.as_str())
        .and_then(name)
        .unwrap_or("Unknown")
        .into()
}
fn load(srv: &Server, root: &Path, q: &str) -> Result<Vec<Setting>> {
    use OptionId::*;
    let get = |path: &str| block_on_fast(srv.read(path)).ok();
    let docs = get(&format!("/api/config?{q}")).ok_or(ERROR)?;
    let user = root.join("config/opencode/opencode.jsonc");
    let config = |id, path: &str, choices: Vec<String>| -> Result<Setting> {
        let (mut saved, mut effective) = ("Unset".to_owned(), "Default".to_owned());
        for doc in docs.as_array().ok_or(ERROR)? {
            if doc["type"] != "document" {
                continue;
            }
            if let Some(value) = doc["info"].pointer(path) {
                effective = selected(value);
                if doc["path"].as_str() == user.to_str() {
                    saved = effective.clone()
                }
            }
        }
        if id == Fetch && matches!(effective.as_str(), "Default" | "Automatic") {
            effective = "direct".into()
        }
        if id == Image && effective == "Default" {
            effective = "Automatic".into()
        }
        if matches!(id, Image | Search) {
            if choices.is_empty() {
                effective.push_str(" · Catalog unavailable")
            } else if choices.len() == 1 {
                effective.push_str(" · Empty catalog")
            }
        }
        Ok(row(id, &saved, &effective, &choices))
    };
    let mut images = vec!["Default".into()];
    if let Some(list) = get(&format!("/api/model?types=image&{q}")).filter(|l| l["data"].is_array())
    {
        for item in list["data"].as_array().into_iter().flatten() {
            if let (Some(provider), Some(id)) = (
                item["providerID"].as_str().and_then(name),
                item["id"].as_str().and_then(name),
            ) {
                images.push(format!("{provider}/{id}"));
                for variant in item["variants"].as_array().into_iter().flatten() {
                    if let Some(v) = variant["id"].as_str().and_then(name) {
                        images.push(format!("{provider}/{id}#{v}"))
                    }
                }
            }
        }
    } else {
        images.clear()
    }
    let mut search = vec!["Off".into()];
    if let Some(list) =
        get(&format!("/api/websearch/provider?{q}")).filter(|l| l["data"].is_array())
    {
        for item in list["data"].as_array().into_iter().flatten() {
            if let Some(v) = item["id"].as_str().and_then(name) {
                search.push(v.into())
            }
        }
    } else {
        search.clear()
    }
    let (proxy, choices) = sigma::proxy::settings(root);
    let active = sigma::proxy::effective();
    let mode = if sigma::managed() && active != proxy {
        format!("{active} · Restart required")
    } else {
        active.to_owned()
    };
    let mut rows = vec![
        config(Image, "/experimental/image_generate", images)?,
        config(Search, "/websearch", search)?,
        config(
            Fetch,
            "/experimental/webfetch",
            vec!["direct".into(), "kimi".into(), "exa".into()],
        )?,
        row(
            Proxy,
            proxy,
            &mode,
            if sigma::managed() { &choices } else { &[] },
        ),
    ];
    let enabled = root.join("nexus-status").is_file();
    let nexus = if enabled {
        get("/api/experimental/nexus/status")
    } else {
        None
    };
    let state = if !enabled {
        "Hidden"
    } else {
        match nexus.as_ref().and_then(|v| v["state"].as_str()) {
            Some("unpaired") => "Unpaired",
            Some("pairing") => "Pairing",
            Some("connecting") => "Connecting",
            Some("ready") => "Ready",
            Some("error") => "Error · Check Nexus",
            _ => "Unavailable",
        }
    };
    rows.push(row(
        Nexus,
        if enabled { "Show" } else { "Hide" },
        state,
        &["Hide".into(), "Show".into()],
    ));
    let active = get("/api/plugin").is_some_and(|data| {
        data["data"].as_array().is_some_and(|l| {
            l.iter()
                .any(|v| v["id"] == "thape-tools" && v["state"]["status"] == "active")
        })
    });
    let preference = active
        .then(|| {
            block_on_fast(srv.write(
                "POST",
                "/api/rpc/thape.transcription/get",
                Some(json!({"input":{}})),
            ))
            .ok()
        })
        .flatten();
    if let Some(output) = preference.as_ref().map(|v| &v["output"])
        && let Some(models) = output["models"].as_array()
    {
        let mut choices = vec!["Default".to_string()];
        choices.extend(
            models
                .iter()
                .filter_map(|m| m["id"].as_str().and_then(name).map(String::from)),
        );
        let selected = output["model"].as_str().and_then(name);
        let current = selected.or_else(|| output["defaultModel"].as_str().and_then(name));
        rows.push(row(
            Speech,
            selected.unwrap_or("Default"),
            current.unwrap_or("Unavailable"),
            &choices,
        ));
    } else {
        rows.push(row(Speech, "—", "Unavailable", &[]))
    }
    Ok(rows)
}

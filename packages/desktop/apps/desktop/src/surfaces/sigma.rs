//! Opt-in development host. Admission verifies the process and registration before restore.
//! An explicit synthetic binding is not evidence of an authenticated employee.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod account;
#[cfg(target_os = "macos")]
pub(crate) mod boundary;
#[cfg(target_os = "macos")]
pub(crate) mod preferences;
#[cfg(target_os = "macos")]
mod routes;
#[cfg(target_os = "macos")]
pub(crate) mod discovery;
#[cfg(target_os = "macos")]
pub(crate) mod chart;
#[cfg(target_os = "macos")]
pub(crate) mod recovery;
#[cfg(target_os = "macos")]
pub(crate) use recovery::{draft_in_scope, restore};
pub(crate) const SETTINGS: &str = "draft_sigma_settings";
use crate::{App, Route, Source};
use opencode_desktop_tab_rs::{Intent, Retention};
use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::servers::ServerKey;
use opencode_ui::palette::Pal;
use rune::{El, Tx, text};

// A reserved local tab uses the shell's existing non-session persistence and history.
pub(crate) const NOTES: &str = "draft_sigma_notes";
const NOTES_COUNT: &str = "sigma.notes.count";

static WINDOW: Slot<Window> = Slot::new();

pub(crate) struct Adapter;

impl Feature<App> for Adapter {
    fn id(&self) -> &'static str {
        "feature.sigma"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&WINDOW);
        builder.add_close("sigma.close", |s| {
            #[cfg(target_os = "macos")]
            s.kernel.slots.get_mut(&WINDOW).discovery.get_mut().clear();
            step(s.kernel.slots.get_mut(&WINDOW), Event::Dispose);
        });
        builder.schedule(
            crate::tick::stage::REACT_SHELL,
            "sigma.route",
            |s, _, tx| {
                #[cfg(target_os = "macos")]
                let changed = {
                    if !boundary::permitted() { return false; }
                    let changed = discovery::poll(s, tx) | poll_open(s, tx);
                    preferences::tick(s, tx);
                    changed
                };
                #[cfg(not(target_os = "macos"))]
                let changed = false;
                let w = s.kernel.slots.untracked(&WINDOW);
                #[cfg(target_os = "macos")]
                let active = match &*s.route {
                    Route::Session { id, .. } if !s.settings_open() => {
                        routes::family(id)
                    }
                    _ => None,
                };
                #[cfg(target_os = "macos")]
                let (shown, bi) = (active == Some("7777"), active == Some("cybros-bi"));
                #[cfg(not(target_os = "macos"))]
                let shown = !s.settings_open()
                    && w.binding
                        .as_ref()
                        .is_some_and(|b| s.route.is_session(&b.session));
                #[cfg(not(target_os = "macos"))]
                let bi = !s.settings_open()
                    && w.binding
                        .as_ref()
                        .is_some_and(|b| s.route.is_session(&b.bi));
                let notes = desk_open(s);
                // Restoration can finish before the notes button exists in the focus tree.
                if notes && matches!(tx.focused(), None | Some("prompt")) {
                    if s.composer.focused {
                        s.composer.focused = false;
                    }
                    tx.focus("sigma-note", true);
                }
                let exists = s.tab(NOTES).is_some();
                let mounting = notes && !matches!(w.desk, Desk::Open(_) | Desk::Failed);
                if shown != matches!(w.agent, Mount::Active(_))
                    || bi != matches!(w.bi, Mount::Active(_))
                    || mounting
                    || (!notes && matches!(w.desk, Desk::Open(_) | Desk::Failed))
                    || (!exists && matches!(w.desk, Desk::Retained(_)))
                {
                    let saved = if mounting {
                        s.composer.focused = false;
                        tx.focus("sigma-note", true);
                        crate::storage::json(
                            &opencode_storage::window_namespace(&s.window.id),
                            NOTES_COUNT,
                        )
                        .and_then(|n| n.as_u64())
                        .unwrap_or(0)
                    } else {
                        0
                    };
                    step(
                        s.kernel.slots.get_mut(&WINDOW),
                        Event::Route {
                            shown,
                            bi,
                            notes,
                            exists,
                            saved,
                        },
                    );
                    return true;
                }
                changed
            },
        );
    }
}

struct Binding {
    origin: String,
    directory: String,
    session: String,
    bi: String,
}

impl Binding {
    fn read() -> Option<Self> {
        if cfg!(target_arch = "wasm32") || !crate::dirs::rooted() {
            return None;
        }
        Some(Self {
            origin: crate::arg("--server")?,
            directory: crate::arg("--sigma-directory")?,
            session: crate::arg("--sigma-session").unwrap_or_default(),
            bi: crate::arg("--sigma-bi").unwrap_or_default(),
        })
    }
}

#[cfg(target_os = "macos")]
struct PendingOpen {
    from: Route,
    id: String,
    expires: std::time::Instant,
    stage: discovery::Open,
}

struct Window {
    #[cfg(target_os = "macos")]
    pending: Option<PendingOpen>,
    #[cfg(target_os = "macos")]
    discovery: std::cell::RefCell<discovery::Queue>,
    #[cfg(target_os = "macos")]
    final_page: Option<String>,
    #[cfg(target_os = "macos")] draft_checked: bool,
    binding: Option<Binding>,
    policy: Retention,
    agent: Mount,
    bi: Mount,
    #[cfg(target_os = "macos")]
    prefs: preferences::Page,
    return_to: Option<String>,
    desk: Desk,
    visits: u32,
    epoch: u64,
}

impl Default for Window {
    fn default() -> Self {
        Self {
            #[cfg(target_os = "macos")]
            pending: None,
            #[cfg(target_os = "macos")]
            discovery: Default::default(),
            #[cfg(target_os = "macos")]
            final_page: None,
            #[cfg(target_os = "macos")] draft_checked: false,
            binding: Binding::read(),
            policy: opencode_desktop_tab_rs::retention(crate::flag("--sigma-retain")),
            agent: Mount::Absent,
            bi: Mount::Absent,
            #[cfg(target_os = "macos")]
            prefs: preferences::Page::default(),
            return_to: None,
            desk: Desk::Closed,
            visits: 0,
            epoch: 0,
        }
    }
}

enum Mount {
    Absent,
    Active(u32),
    Retained(u32),
}
enum Desk {
    Closed,
    Open(u64),
    Retained(u64),
    Failed,
}
enum Event {
    Route {
        shown: bool,
        bi: bool,
        notes: bool,
        exists: bool,
        saved: u64,
    },
    Add,
    Close(bool),
    Dispose,
}

fn step(w: &mut Window, event: Event) {
    match event {
        Event::Route {
            shown,
            bi,
            notes,
            exists,
            saved,
        } => {
            if notes && !matches!(w.desk, Desk::Open(_)) {
                w.visits = if matches!(w.desk, Desk::Retained(_)) {
                    w.visits.saturating_add(1)
                } else {
                    1
                };
            }
            w.desk = match (&w.desk, notes, exists, w.policy) {
                (_, _, false, _) => Desk::Closed,
                (_, true, _, _) if crate::flag("--sigma-fail-notes") => Desk::Failed,
                (Desk::Open(n) | Desk::Retained(n), true, _, _) => Desk::Open(*n),
                (_, true, _, _) => Desk::Open(saved),
                (Desk::Open(n) | Desk::Retained(n), false, _, Retention::Retain) => {
                    Desk::Retained(*n)
                }
                _ => Desk::Closed,
            };
            for (state, active, name) in
                [(&mut w.agent, shown, "7777"), (&mut w.bi, bi, "cybros-bi")]
            {
                #[cfg(target_os = "macos")]
                let retain = !routes::release(name);
                #[cfg(not(target_os = "macos"))]
                let retain = false;
                *state = match (&*state, active, retain) {
                    (Mount::Active(n), true, _) => Mount::Active(*n),
                    (Mount::Retained(n), true, _) => Mount::Active(n.saturating_add(1)),
                    (Mount::Absent, true, _) => Mount::Active(1),
                    (Mount::Active(n) | Mount::Retained(n), false, true) => Mount::Retained(*n),
                    _ => Mount::Absent,
                };
            }
        }
        Event::Add => {
            if let Desk::Open(n) = &mut w.desk {
                *n = n.saturating_add(1);
            }
            return;
        }
        Event::Close(true) => w.bi = Mount::Absent,
        Event::Close(false) => w.agent = Mount::Absent,
        Event::Dispose => {
            w.desk = Desk::Closed;
            w.agent = Mount::Absent;
            w.bi = Mount::Absent;
            #[cfg(target_os = "macos")]
            {
                w.prefs.close();
                w.pending = None;
            }
            w.binding = None;
        }
    }
    w.epoch = w.epoch.wrapping_add(1);
}

pub(crate) fn reserved(s: &App, id: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = s;
        routes::target(id).is_none_or(|t| t.0 != "build")
    }
    #[cfg(not(target_os = "macos"))]
    s.kernel
        .slots
        .get(&WINDOW)
        .binding
        .as_ref()
        .is_some_and(|b| b.session == id || b.bi == id)
}

fn scope(s: &App, id: &str) -> Result<(), &'static str> {
    let w = s.kernel.slots.get(&WINDOW);
    let b = w
        .binding
        .as_ref()
        .ok_or("7777 unavailable without a binding")?;
    if !matches!(&*s.source, Source::Live { server, .. } if server.base == b.origin) {
        return Err("7777 unavailable on this server");
    }
    #[cfg(target_os = "macos")]
    let (expected, directory) = routes::target(id).ok_or("Unavailable for this account")?;
    #[cfg(not(target_os = "macos"))]
    let (expected, directory) = ("7777", b.directory.as_str());
    if expected == "7777" && directory != b.directory {
        return Err("Directory mismatch");
    }
    let check = |info: &opencode_kit::model::SessionInfo| {
        if info.agent.as_str() != expected {
            return Err("7777 unavailable for this agent");
        }
        if info.directory.as_str() != directory {
            return Err("7777 unavailable in this directory");
        }
        Ok(())
    };
    // Between window updates the same server's shared data lives in its peer.
    s.session(id)
        .map(check)
        .or_else(|| {
            s.store
                .with_server_data(|sessions, _| {
                    sessions.iter().find(|info| info.id == id).map(check)
                })
                .flatten()
        })
        .unwrap_or(Err("Waiting for 7777 metadata"))
}

pub(crate) fn closed(s: &mut App, server: &ServerKey, id: &str) {
    if server == crate::servers::runtime::active(s) && reserved(s, id) {
        #[cfg(target_os = "macos")]
        let bi = {
            let Some(name) = routes::family(id) else { return };
            if matches!(&*s.route, Route::Session {id: active, ..}
                if active != id && routes::target(active).is_some_and(|t| t.0 == name)) {
                return;
            }
            name == "cybros-bi"
        };
        #[cfg(not(target_os = "macos"))]
        let bi = s
            .kernel
            .slots
            .get(&WINDOW)
            .binding
            .as_ref()
            .is_some_and(|b| b.bi == id);
        step(s.kernel.slots.get_mut(&WINDOW), Event::Close(bi));
    }
}

pub(crate) fn rail(s: &App, p: &Pal) -> El {
    #[cfg(target_os = "macos")]
    let tabs = routes::menu();
    #[cfg(not(target_os = "macos"))]
    let tabs = vec!["opencode"];
    let rail = opencode_desktop_tab_rs::rail(p, s.settings.keep_service_running, chinese(), &tabs, |intent, button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| dispatch(s, tx, intent))
    });
    #[cfg(target_os = "macos")]
    let rail = rail.children(recovery::recent(s, p));
    rail
}
fn chinese() -> bool {
    opencode_i18n::locale().id().starts_with("zh")
}

pub(crate) fn shortcut(s: &mut App, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
    if !ev.mods.cmd
        || !ev.mods.shift
        || ev.mods.ctrl
        || ev.mods.alt
        || s.composer.is_composing()
        || s.settings_open()
    {
        return false;
    }
    let intent = match ev.key {
        rune::Key::Command('7') => Intent::Agent,
        rune::Key::Command('8') => Intent::Bi,
        rune::Key::Command('9') => Intent::Preferences,
        _ => return false,
    };
    dispatch(s, tx, intent);
    true
}

#[cfg(target_os = "macos")]
pub(crate) fn commands() -> Vec<(&'static str, &'static str, &'static str, Intent)> {
    let visible = routes::menu();
    let mut actions = Vec::new();
    if visible.contains(&"7777") {
        actions.push(("Go/SigmaAgent", "7777", "mod+shift+7", Intent::Agent))
    }
    if visible.contains(&"cybros-bi") {
        actions.push(("Go/SigmaBi", "Cybros BI", "mod+shift+8", Intent::Bi))
    }
    actions.push((
        "Go/SigmaPreferences",
        opencode_desktop_tab_rs::SETTINGS,
        "mod+shift+9",
        Intent::Preferences,
    ));
    actions
}

#[cfg(target_os = "macos")]
pub(crate) fn link(url: &str) -> bool {
    boundary::live() && routes::allowed_link(url)
}

// A checked link may arrive before this window has adopted its peer's metadata.
// A later selection, lost authority or disposal must cancel the delayed action.
#[cfg(target_os = "macos")]
pub(crate) fn open_link(s: &mut App, id: String, tx: &mut Tx) {
    if !boundary::live() || !routes::valid_id(&id) || s.composer.is_composing() { return; }
    // The policy index and the window's session list page independently.
    // Request the authorized target once instead of waiting for a list refresh.
    if known(&id) && s.session(&id).is_none() {
        s.fetch_missing_lineage(&id);
    }
    s.kernel.slots.get_mut(&WINDOW).pending = Some(PendingOpen {
        id,
        from: (*s.route).clone(),
        stage: discovery::Open::Waiting,
        expires: std::time::Instant::now() + std::time::Duration::from_secs(6),
    });
    tx.wake_after(std::time::Duration::ZERO);
}

#[cfg(target_os = "macos")]
fn poll_open(s: &mut App, tx: &mut Tx) -> bool {
    if !s.window.is_settings()
        && s.pages.has_pool()
        && !crate::launch::waiting(s)
        && let Some(id) = routes::startup()
    {
        open_link(s, id, tx);
    }
    let Some(req) = &s.kernel.slots.untracked(&WINDOW).pending else {
        return false;
    };
    if req.from != *s.route || s.composer.is_composing() || !boundary::live() {
        s.kernel.slots.get_mut(&WINDOW).pending = None;
        return false;
    }
    let id = req.id.clone();
    let expires = req.expires;
    let mut stage = req.stage;
    if !stage.ready(s, &id) {
        if let Some(req) = &mut s.kernel.slots.get_mut(&WINDOW).pending {
            req.stage = stage;
        }
        if std::time::Instant::now() < expires {
            tx.wake_after(std::time::Duration::from_millis(32));
            return false;
        }
        s.kernel.slots.get_mut(&WINDOW).pending = None;
        *s.diag.status = "Session or draft unavailable · Retry from the sidebar".into();
        return true;
    }
    s.kernel.slots.get_mut(&WINDOW).pending = None;
    s.open(&id, tx);
    if s.route.is_session(&id) {
        s.focus_composer(tx);
        tx.settle();
    }
    true
}

pub(crate) fn dispatch(s: &mut App, tx: &mut Tx, intent: Intent) {
    #[cfg(target_os = "macos")]
    if !boundary::live() || s.composer.is_composing() {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        s.kernel.slots.get_mut(&WINDOW).pending = None;
    }
    #[cfg(target_os = "macos")]
    let _ = routes::startup();
    match intent {
        Intent::Home => {
            s.open_home(tx);
        }
        Intent::Cancel => {
            #[cfg(target_os = "macos")]
            boundary::cancel(tx);
        }
        Intent::Preferences => {
            if s.tab(SETTINGS).is_none() {
                s.tabs.push(crate::tabs::Tab::draft(SETTINGS, ""));
                s.save_tabs();
            }
            s.select_tab(SETTINGS, tx);
            s.composer.focused = false;
            tx.focus("sigma-refresh", true);
        }
        Intent::New(name) =>
        {
            #[cfg(target_os = "macos")]
            if let Some(directory) = routes::draft(name) {
                s.close_settings();
                s.project_state.home_menu_open = false;
                *s.default_dir = directory;
                *s.opening = None;
                s.open_draft_for(name);
                crate::view::sidebar::rows::start_at_top(s, tx);
                tx.settle();
                crate::new_worktree::forget_new_worktree(s);
                s.focus_composer(tx);
                tx.instant();
            }
        }
        Intent::Bi | Intent::Agent => {
            #[cfg(target_os = "macos")]
            {
                let Some(b) = &s.kernel.slots.get(&WINDOW).binding else {
                    return;
                };
                let (name, hint) = if matches!(intent, Intent::Bi) {
                    ("cybros-bi", &b.bi)
                } else {
                    ("7777", &b.session)
                };
                if let Some(id) = routes::first(name, hint) {
                    open_link(s, id, tx);
                    poll_open(s, tx);
                } else if routes::draft(name).is_some() {
                    dispatch(s, tx, Intent::New(name));
                }
            }
        }
        Intent::Keep | Intent::Relaunch | Intent::Handoff => {
            #[cfg(target_os = "macos")]
            match intent {
                Intent::Keep => s.set_keep_service_running(!s.settings.keep_service_running),
                Intent::Handoff => {
                    crate::servers::sidecar::sigma::request_handoff();
                    tx.quit();
                }
                _ => {
                    // The disposable issuer must supply a fresh pipe to the next app.
                    crate::background_notice::mark_relaunch();
                    tx.quit();
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                *s.diag.status = "Managed service unavailable on this platform".into();
            }
        }
        Intent::End => {
            #[cfg(target_os = "macos")]
            boundary::request_end(tx);
            #[cfg(not(target_os = "macos"))]
            {
                *s.diag.status = "Native account required".into();
            }
        }
        Intent::Desk => {
            if let Route::Session { id, .. } = &*s.route {
                let id = id.clone();
                s.kernel.slots.get_mut(&WINDOW).return_to = Some(id);
            }
            if s.tab(NOTES).is_none() {
                s.tabs.push(crate::tabs::Tab::draft(NOTES, ""));
                s.save_tabs();
            }
            s.select_tab(NOTES, tx);
            s.composer.focused = false;
            tx.focus("sigma-note", true);
        }
    }
}

fn settings_open(s: &App) -> bool {
    !s.settings_open()
        && matches!(&*s.route,Route::Draft(id) if id==SETTINGS)
        && s.tab(SETTINGS).is_some()
}

pub(crate) fn local(id: &str) -> bool {
    matches!(id, NOTES | SETTINGS)
}
pub(crate) fn local_open(s: &App) -> bool {
    desk_open(s) || settings_open(s)
}

pub(crate) fn desk_open(s: &App) -> bool {
    !s.settings_open()
        && matches!(&*s.route, Route::Draft(id) if id == NOTES)
        && s.tab(NOTES).is_some()
}

pub(crate) fn desk(s: &App, p: &Pal) -> El {
    if settings_open(s) {
        #[cfg(target_os = "macos")]
        return preferences::view(s, p);
        #[cfg(not(target_os = "macos"))]
        return text("Requires a verified Mac service").color(p.faint);
    }
    let w = s.kernel.slots.get(&WINDOW);
    let epoch = w.epoch;
    if matches!(w.desk, Desk::Failed) {
        return opencode_desktop_tab_rs::unavailable(p).on_press(
            move |s: &mut App, tx: &mut Tx| {
                if desk_open(s) && s.kernel.slots.get(&WINDOW).epoch == epoch {
                    if let Some(id) = s.kernel.slots.get(&WINDOW).return_to.clone()
                        && can_open(s, &id)
                    {
                        s.open(&id, tx);
                        s.focus_composer(tx);
                    } else {
                        s.open_home(tx);
                    }
                    tx.instant();
                }
            },
        );
    }
    let Desk::Open(count) = w.desk else {
        return rune::el();
    };
    opencode_desktop_tab_rs::desk(p, count, w.visits, |button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| {
            if desk_open(s) && s.kernel.slots.get(&WINDOW).epoch == epoch {
                step(s.kernel.slots.get_mut(&WINDOW), Event::Add);
                if s.persists()
                    && let Desk::Open(value) = s.kernel.slots.get(&WINDOW).desk
                {
                    crate::windows::store::save_owned(&s.window, NOTES_COUNT, value.into());
                }
                tx.focus("sigma-note", true);
            }
        })
    })
}

pub(crate) fn page(s: &App, p: &Pal, id: &str, render: impl FnOnce() -> El) -> El {
    let w = s.kernel.slots.get(&WINDOW);
    if let Err(reason) = scope(s, id) {
        return text(reason).color(p.faint);
    }
    // The host may hold the previous transcript while a route is opening.
    if s.displayed_session(id) != Some(id) {
        return text("Loading 7777…").color(p.faint);
    }
    #[cfg(target_os = "macos")]
    let is_bi = routes::family(id) == Some("cybros-bi");
    #[cfg(not(target_os = "macos"))]
    let is_bi = w.binding.as_ref().is_some_and(|b| b.bi == id);
    let messages = s.transcripts.get(id).map_or(0, |t| t.messages.len());
    let visits = match if is_bi { &w.bi } else { &w.agent } {
        Mount::Active(n) => *n,
        _ if is_bi => return text("Opening Cybros BI…").color(p.faint),
        _ => return text("Opening 7777…").color(p.faint),
    };
    let session = id.to_owned();
    let epoch = w.epoch;
    let status = opencode_agent_7777_rs::Status {
        name: if is_bi { "Cybros BI" } else { "7777" },
        messages, cost: s.session(id).map(|row| row.cost),
        busy: s.session_executing(id),
        visits,
    };
    opencode_agent_7777_rs::page(p, status, render(), |button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| {
            if !s.settings_open()
                && s.kernel.slots.get(&WINDOW).epoch == epoch
                && let Route::Session { id, .. } = &*s.route
                && *id == session && scope(s, id).is_ok()
                && s.displayed_session(id) == Some(id)
            {
                s.focus_composer(tx);
            }
        })
    })
}

pub(crate) fn can_open(s: &App, id: &str) -> bool {
    #[cfg(target_os = "macos")]
    { boundary::live() && known(id) && (s.session(id).is_none() || scope(s, id).is_ok()) }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn prepare(s: &mut App, id: &str, tx: &mut Tx) -> bool {
    if !known(id) { open_link(s, id.to_owned(), tx); return false; }
    if !can_open(s, id) { return false; }
    if recovery::ready(s, id, None) { return true; }
    open_link(s, id.to_owned(), tx);
    false
}

pub(crate) fn can_submit(s: &App) -> bool {
    #[cfg(target_os = "macos")]
    if !boundary::live() {
        return false;
    }
    match &*s.route {
        Route::Draft(id) if local(id) => false,
        #[cfg(target_os = "macos")]
        Route::Draft(id) => draft_in_scope(id, s.draft_dir()),
        #[cfg(target_os = "macos")]
        Route::Session { id, .. } if routes::target(id).is_some_and(|t| t.0 == "explore") => false,
        Route::Session { id, .. } => scope(s, id).is_ok() && s.displayed_session(id) == Some(id),
        _ => true,
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn can_choose(s: &App, proposed: Option<&str>) -> bool {
    match &*s.route {
        Route::Session { id, .. } => routes::choice(id, proposed),
        Route::Draft(id) if !local(id) => {
            recovery::owner(id).is_some_and(|agent| {
                proposed.unwrap_or("build") == agent && routes::draft_allowed(agent, s.draft_dir())
            })
        }
        _ => false,
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn event_allowed(s: &mut App, m: &opencode_kit::client::Incoming) -> bool {
    use opencode_kit::client::Incoming;
    if !boundary::live() { return false; }
    let id = match m {
        Incoming::Event { ty, data, .. } => {
            let id = data["sessionID"].as_str().or_else(|| data["form"]["sessionID"].as_str());
            if ty == "session.deleted" && let Some(id) = id { discovery::deleted(s, id); }
            if ty == "experimental.job.updated" {
                let job = &data["info"];
                if let Some(child) = job["childSessionID"].as_str() && !known(child) {
                    discovery::enqueue(s, child);
                    return false;
                }
                return routes::job_event(job);
            }
            if id == Some("global") { return routes::global_event(ty, data); }
            if let Some(id) = id && matches!(ty.as_str(), "session.created" | "session.forked" | "session.execution.started" | "session.step.started")
                && !known(id) && !s.queue.starts.has(id)
            {
                discovery::enqueue(s, id);
                return false;
            }
            id
        }
        Incoming::Delta(v) => Some(v.session_id.as_str()),
        Incoming::StepStreamed(v) => Some(v.session_id.as_str()),
        Incoming::PartLifecycle(v) => Some(v.session_id.as_str()),
        Incoming::UsageUpdated(v) => Some(v.session_id.as_str()),
        Incoming::ToolProgress { session_id, .. } => Some(session_id.as_str()),
        Incoming::ToolEvent(v) => Some(v.session_id.as_ref()),
        _ => None,
    };
    id.is_none_or(|id| known(id) || s.queue.starts.has(id))
}

#[cfg(target_os = "macos")]
pub(crate) fn known(id: &str) -> bool {
    routes::target(id).is_some()
}

#[cfg(target_os = "macos")]
pub(crate) fn delivered(ty: &str, data: &serde_json::Value) {
    if matches!(
        ty,
        "config.updated"
            | "location.shutdown"
            | "plugin.updated"
            | "model.updated"
            | "server.connected"
            | "nexus.updated"
    ) {
        preferences::invalidate()
    }
    if ty == "session.deleted"
        && let Some(id) = data["sessionID"].as_str()
    {
        routes::remove(id)
    }
}

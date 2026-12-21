//! Opt-in development host. Admission verifies the process and registration before restore.
//! An explicit synthetic binding is not evidence of an authenticated employee.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod account;
#[cfg(target_os = "macos")]
pub(crate) mod boundary;
#[cfg(target_os = "macos")]
mod routes;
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
            step(s.kernel.slots.get_mut(&WINDOW), Event::Dispose);
        });
        builder.schedule(
            crate::tick::stage::REACT_SHELL,
            "sigma.route",
            |s, _, tx| {
                let w = s.kernel.slots.untracked(&WINDOW);
                let shown = !s.settings_open()
                    && w.binding
                        .as_ref()
                        .is_some_and(|b| s.route.is_session(&b.session));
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
                            notes,
                            exists,
                            saved,
                        },
                    );
                    return true;
                }
                false
            },
        );
    }
}

struct Binding {
    origin: String,
    directory: String,
    session: String,
}

impl Binding {
    fn read() -> Option<Self> {
        if cfg!(target_arch = "wasm32") || !crate::dirs::rooted() {
            return None;
        }
        Some(Self {
            origin: crate::arg("--server")?,
            directory: crate::arg("--sigma-directory")?,
            session: crate::arg("--sigma-session")?,
        })
    }
}

struct Window {
    binding: Option<Binding>,
    policy: Retention,
    agent: Mount,
    desk: Desk,
    visits: u32,
    epoch: u64,
}

impl Default for Window {
    fn default() -> Self {
        Self {
            binding: Binding::read(),
            policy: opencode_desktop_tab_rs::retention(crate::flag("--sigma-retain")),
            agent: Mount::Absent,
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
        notes: bool,
        exists: bool,
        saved: u64,
    },
    Add,
    Close,
    Dispose,
}

fn step(w: &mut Window, event: Event) {
    match event {
        Event::Route {
            shown,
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
            w.agent = match (&w.agent, shown, w.policy) {
                (Mount::Active(n), true, _) => Mount::Active(*n),
                (Mount::Retained(n), true, _) => Mount::Active(n.saturating_add(1)),
                (Mount::Absent, true, _) => Mount::Active(1),
                (Mount::Active(n) | Mount::Retained(n), false, Retention::Retain) => {
                    Mount::Retained(*n)
                }
                _ => Mount::Absent,
            };
        }
        Event::Add => {
            if let Desk::Open(n) = &mut w.desk {
                *n = n.saturating_add(1);
            }
            return;
        }
        Event::Close => w.agent = Mount::Absent,
        Event::Dispose => {
            w.desk = Desk::Closed;
            w.agent = Mount::Absent;
            w.binding = None;
        }
    }
    w.epoch = w.epoch.wrapping_add(1);
}

pub(crate) fn reserved(s: &App, id: &str) -> bool {
    s.kernel
        .slots
        .get(&WINDOW)
        .binding
        .as_ref()
        .is_some_and(|b| b.session == id)
}

fn scope(s: &App, id: &str) -> Result<(), &'static str> {
    let w = s.kernel.slots.get(&WINDOW);
    let b = w
        .binding
        .as_ref()
        .ok_or("7777 unavailable without a binding")?;
    if id != b.session
        || !matches!(&*s.source, Source::Live { server, .. } if server.base == b.origin)
    {
        return Err("7777 unavailable on this server");
    }
    let check = |info: &opencode_kit::model::SessionInfo| {
        if info.agent.as_str() != "7777" {
            return Err("7777 unavailable for this agent");
        }
        if info.directory.as_str() != b.directory {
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
        step(s.kernel.slots.get_mut(&WINDOW), Event::Close);
    }
}

pub(crate) fn rail(p: &Pal, keep: bool) -> El {
    opencode_desktop_tab_rs::rail(p, keep, |intent, button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| match intent {
            Intent::Bi => {
                if let Some(id) = crate::arg("--sigma-bi") {
                    s.open(&id, tx);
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
                #[cfg(target_arch = "wasm32")]
                {
                    *s.diag.status = "Native account required".into();
                }
            }
            Intent::Agent => {
                let id = s
                    .kernel
                    .slots
                    .get(&WINDOW)
                    .binding
                    .as_ref()
                    .map(|b| b.session.clone());
                if let Some(id) = id.filter(|id| scope(s, id).is_ok()) {
                    s.open(&id, tx);
                } else {
                    *s.diag.status = "7777 unavailable for this session".into();
                }
            }
            Intent::Desk => {
                if s.tab(NOTES).is_none() {
                    s.tabs.push(crate::tabs::Tab::draft(NOTES, ""));
                    s.save_tabs();
                }
                s.select_tab(NOTES, tx);
                s.composer.focused = false;
                tx.focus("sigma-note", true);
            }
        })
    })
}

pub(crate) fn desk_open(s: &App) -> bool {
    !s.settings_open()
        && matches!(&*s.route, Route::Draft(id) if id == NOTES)
        && s.tab(NOTES).is_some()
}

pub(crate) fn desk(s: &App, p: &Pal) -> El {
    let w = s.kernel.slots.get(&WINDOW);
    let epoch = w.epoch;
    if matches!(w.desk, Desk::Failed) {
        return opencode_desktop_tab_rs::unavailable(p).on_press(
            move |s: &mut App, tx: &mut Tx| {
                if desk_open(s) && s.kernel.slots.get(&WINDOW).epoch == epoch {
                    s.open_home(tx);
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
    let visits = match w.agent {
        Mount::Active(n) => n,
        _ => return text("Opening 7777…").color(p.faint),
    };
    let epoch = w.epoch;
    let status = opencode_agent_7777_rs::Status {
        messages: s.transcripts.get(id).map_or(0, |t| t.messages.len()),
        busy: s.session_executing(id),
        visits,
    };
    opencode_agent_7777_rs::page(p, status, render(), |button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| {
            if !s.settings_open()
                && s.kernel.slots.get(&WINDOW).epoch == epoch
                && let Route::Session { id, .. } = &*s.route
                && scope(s, id).is_ok()
                && s.displayed_session(id) == Some(id)
            {
                s.focus_composer(tx);
            }
        })
    })
}

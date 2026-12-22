//! Managed Sigma destinations use reserved, non-session tabs. Only the selected document
//! owns a bridge. Replacing it drops the lease, including when the same tab reopens.
pub(crate) mod account;
mod assets;
pub(crate) mod boundary;
mod bridge;
mod lifecycle;
mod operations;
mod routes;
pub(crate) use bridge::{allocated, receive};
pub(crate) use lifecycle::defer_close;

use crate::plugin_host::native::embeds::{self, EmbedAction, machine::EMBEDS};
use crate::{App, Route};
use opencode_desktop_tab_rs::{Intent, LOCKED, MISSING};
use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_ui::palette::Pal;
use rune::{El, Tx, text};
use std::sync::Arc;

const AGENTS: [(&str, &str); 3] = [
    ("draft_sigma_7777", "7777"),
    ("draft_sigma_bi", "cybros-bi"),
    ("draft_sigma_meeting", "plm-meeting"),
];
const PLUGIN: &str = "sigma";
static WINDOW: Slot<Window> = Slot::new();

pub(crate) fn agent(id: &str) -> Option<&'static str> {
    AGENTS
        .iter()
        .find(|(key, _)| *key == id)
        .map(|(_, name)| *name)
}

pub(crate) fn label(id: &str) -> Option<&'static str> {
    let name = agent(id)?;
    Some(routes::label(name).unwrap_or(name))
}

fn destination(s: &App) -> Option<&'static str> {
    if s.settings_open() {
        return None;
    }
    match &*s.route {
        Route::Draft(id) => agent(id),
        Route::Session { id, .. } => {
            // A deleted direct tab stays in the agent shell while its renderer
            // recovers to a draft. Never hand it back to the native composer.
            routes::family(id)
                .or_else(|| routes::removed(id))
                .filter(|a| AGENTS.iter().any(|(_, name)| name == a))
        }
        _ => None,
    }
}

fn direct(s: &App) -> Option<&str> {
    match &*s.route {
        Route::Session { id, .. } => Some(id),
        _ => None,
    }
}

pub(crate) fn document(s: &App, url: &str) -> bool {
    matches!(s.kernel.slots.untracked(&WINDOW), Window::Active(m)
        if m.lease.url == url && m.lease.live() && (m.departure.pending() || destination(s) == Some(m.lease.agent)
        && direct(s) == m.lease.session.as_deref())
        && rune::Tracked::untracked(&s.plugins).is_builtin_plugin(PLUGIN))
}

pub(crate) fn desk_open(s: &App) -> bool {
    destination(s).is_some() || departing(s)
}

pub(crate) fn departing(s: &App) -> bool {
    matches!(s.kernel.slots.get(&WINDOW), Window::Active(m) if m.departure.pending())
}

#[derive(Default)]
enum Window {
    #[default]
    Native,
    Closing,
    Unavailable(&'static str),
    Active(Box<bridge::Mount>),
}
impl Window {
    fn step(&mut self, event: Option<Window>) {
        *self = event.unwrap_or_default();
    }
    fn name(&self) -> Option<&'static str> {
        match self {
            Self::Active(m) => Some(m.lease.agent),
            Self::Unavailable(name) => Some(name),
            Self::Native | Self::Closing => None,
        }
    }
}

pub(crate) struct Adapter;
impl Feature<App> for Adapter {
    fn id(&self) -> &'static str {
        "feature.sigma"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&WINDOW);
        builder.register_slot(&bridge::WORKERS);
        builder.add_close("sigma.close", |s| {
            s.kernel.slots.get_mut(&WINDOW).step(None)
        });
        builder.schedule(
            crate::tick::stage::REACT_SHELL,
            "sigma.route",
            |s, _, tx| lifecycle::route(s, tx),
        );
    }
}

pub(crate) fn rail(p: &Pal, keep: bool) -> El {
    use crate::servers::sidecar::sigma::{managed, proxy};
    let proxy = managed().then(proxy::label);
    let tabs = routes::menu().into_iter().filter_map(|agent| {
        let (id, _) = AGENTS.iter().find(|(_, name)| *name == agent)?;
        Some((*id, routes::label(agent)?))
    });
    opencode_desktop_tab_rs::rail(p, keep, proxy.as_deref(), tabs, |intent, button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| match intent {
            Intent::Destination(id) => {
                if !boundary::live() || agent(id).and_then(routes::draft).is_none() {
                    return;
                }
                if s.tab(id).is_none() {
                    s.tabs.push(crate::tabs::Tab::draft(id, ""));
                    s.save_tabs();
                }
                if matches!(s.kernel.slots.untracked(&WINDOW), Window::Unavailable(_)) {
                    s.kernel.slots.get_mut(&WINDOW).step(None);
                }
                s.select_tab(id, tx);
            }
            Intent::Keep => s.set_keep_service_running(!s.settings.keep_service_running),
            Intent::Handoff => {
                crate::servers::sidecar::sigma::request_handoff();
                tx.quit();
            }
            Intent::Exit => boundary::cancel(tx),
            Intent::Proxy => {
                if boundary::live() {
                    proxy::cycle();
                    tx.instant();
                }
            }
            Intent::End => boundary::request_end(tx),
        })
    })
}

pub(crate) fn desk(s: &App, p: &Pal) -> El {
    if !boundary::permitted() {
        return text(LOCKED).color(p.faint);
    }
    if matches!(s.kernel.slots.get(&WINDOW), Window::Unavailable(_)) {
        return rune::row()
            .center_y()
            .child(text("SigmaAgents could not start.").color(p.faint))
            .child(
                rune::row()
                    .role("button")
                    .label("Retry")
                    .px(8.0)
                    .hover(p.hover)
                    .child(text("Retry").color(p.text))
                    .on_press(|s: &mut App, tx: &mut Tx| {
                        if matches!(s.kernel.slots.untracked(&WINDOW), Window::Unavailable(_)) {
                            s.kernel.slots.get_mut(&WINDOW).step(None);
                            tx.instant();
                        }
                    }),
            );
    }
    if let Window::Active(m) = s.kernel.slots.get(&WINDOW)
        && (m.departure.pending()
            || destination(s) == Some(m.lease.agent) && direct(s) == m.lease.session.as_deref())
        && let Some(el) = crate::plugin_host::ui::slots::sigma_main(s, p, &m.lease.url)
    {
        if matches!(m.departure, lifecycle::Departure::Recover { .. }) {
            let choice = |label: &'static str, retry| {
                rune::row()
                    .role("button")
                    .label(label)
                    .px(8.0)
                    .hover(p.hover)
                    .child(text(label).color(p.text))
                    .on_press(move |s: &mut App, tx: &mut Tx| lifecycle::recover(s, tx, retry))
            };
            return rune::col()
                .grow(1.0)
                .w_full()
                .child(
                    rune::row()
                        .center_y()
                        .h(36.0)
                        .child(text("Draft not saved").color(p.text))
                        .child(choice("Retry save", true))
                        .child(choice("Leave without saving", false)),
                )
                .child(el);
        }
        return el;
    }
    text(MISSING).color(p.faint)
}

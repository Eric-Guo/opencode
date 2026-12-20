//! A draft can share its project with another agent. Its immutable id keeps
//! its origin even when the bounded model selection history evicts the pick.
use super::{local, routes};
use crate::App;
use opencode_kit::servers::TabKey;
use opencode_servers::tabs::SessionTab;
use serde_json::Value;

pub(crate) fn owner(id: &str) -> Option<&str> {
    let (name, nonce) = id.strip_prefix("draft_sigma_")?.split_once('_')?;
    (matches!(name, "build" | "7777" | "cybros-bi") && !nonce.is_empty()).then_some(name)
}

pub(crate) fn draft_in_scope(id: &str, directory: &str) -> bool {
    local(id) || owner(id).is_some_and(|name| routes::draft_allowed(name, directory))
}

pub(crate) fn hydrate(s: &App, key: &TabKey) -> bool {
    match key {
        TabKey::Draft(id) => s
            .tabs
            .iter()
            .chain(s.gestures.closed.entries().map(|e| &e.tab))
            .any(|t| {
                t.is_draft()
                    && t.id == *id
                    && t.server.is_sidecar()
                    && draft_in_scope(id, &t.directory)
            }),
        TabKey::Session { server, session_id } => server.is_sidecar() && super::known(session_id),
    }
}

pub(crate) fn session_in_scope(t: &SessionTab) -> bool {
    t.server.is_sidecar()
        && super::known(&t.session_id)
        && t.route_session_id.as_deref().is_none_or(super::known)
        && t.route_parent_id.as_deref().is_none_or(super::known)
}

pub(crate) fn closed_draft(row: &Value, now_ms: i64) -> bool {
    row["server"].as_str() == Some(opencode_kit::servers::ServerKey::sidecar().as_str())
        && (row["closedAt"]
            .as_i64()
            .is_some_and(|at| crate::tabs::expired(at, now_ms))
            || row["draftID"]
                .as_str()
                .zip(row["directory"].as_str())
                .is_some_and(|(id, dir)| draft_in_scope(id, dir)))
}

pub(crate) fn new_agent(s: &App) -> Option<&'static str> {
    let current = match &*s.route {
        crate::Route::Session { id, .. } => routes::target(id).map(|t| t.0),
        crate::Route::Draft(id) => owner(id),
        _ => None,
    };
    ["7777", "cybros-bi", "build"]
        .into_iter()
        .find(|&name| current == Some(name) && routes::draft_allowed(name, &s.default_dir))
        .or_else(|| {
            ["build", "cybros-bi", "7777"]
                .into_iter()
                .find(|name| routes::draft_allowed(name, &s.default_dir))
        })
}

pub(super) fn ready(s: &mut App, id: &str, requested: Option<&mut bool>) -> bool {
    let key = TabKey::session(opencode_kit::servers::ServerKey::sidecar(), id);
    crate::restore::doc::resume_draft(s, key, requested)
}

// Filter the decoded copy before boot previews, recent URLs, drafts or closed tabs are adopted.
pub(crate) fn restore(doc: &mut opencode_servers::tabs::WindowDoc) {
    use opencode_kit::servers::key::{Route as Saved, TabKey};
    use opencode_servers::tabs::{SessionTab, Tab};
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let allowed = |id: &str| {
        routes::target(id).is_some() || std::time::Instant::now() < deadline && routes::resolve(id)
    };
    let session = |t: &SessionTab| {
        t.server.is_sidecar()
            && allowed(&t.session_id)
            && t.route_session_id.as_deref().is_none_or(allowed)
            && t.route_parent_id.as_deref().is_none_or(allowed)
    };
    let mut drafts = std::collections::HashSet::new();
    if let Some(tabs) = &mut doc.tabs {
        // Unread entries round-trip through normal tab persistence. They are never
        // passed to the sidebar or preview machinery and are rechecked next launch.
        tabs.retain(|t| {
            let show = match t {
                Tab::Session(t) => session(t),
                Tab::Draft(t) => {
                    let visible =
                        t.server.is_sidecar() && draft_in_scope(&t.draft_id, &t.directory);
                    if visible {
                        drafts.insert(t.draft_id.clone());
                    }
                    visible
                }
            };
            if !show {
                doc.unread_tabs.push(t.to_json());
            }
            show
        });
    }
    let valid = |k: &TabKey| match k {
        TabKey::Session { server, session_id } => server.is_sidecar() && allowed(session_id),
        TabKey::Draft(id) => drafts.contains(id),
    };
    doc.info.retain(|(k, _)| valid(k));
    doc.drafts.retain(|(k, _)| valid(k));
    doc.closed.retain(|entry| {
        if session(&entry.tab) {
            return true;
        }
        doc.unread_closed.push(entry.to_json());
        false
    });
    if doc.recent.as_ref().is_some_and(|k| !valid(k)) {
        doc.recent = None
    }
    match doc.route() {
        Some(Saved::Session { server, session_id })
            if !server.is_sidecar() || !allowed(&session_id) =>
        {
            doc.last_active_url = None
        }
        Some(Saved::Draft(id)) if !drafts.contains(&id) => doc.last_active_url = None,
        _ => (),
    }
}

pub(super) fn recent(s: &App, p: &opencode_ui::palette::Pal) -> Vec<rune::El> {
    [
        ("7777", "7777", "sigma-recent-agent"),
        ("cybros-bi", "Cybros BI", "sigma-recent-bi"),
    ]
    .into_iter()
    .filter_map(|(agent, name, key)| {
        let latest = |sessions: &[opencode_kit::model::SessionInfo]| {
            sessions
                .iter()
                .filter(|row| {
                    row.agent.as_str() == agent
                        && row.parent.is_none()
                        && row.archived().is_none()
                        && !row.title.is_empty()
                })
                .max_by_key(|row| row.updated)
                .map(|row| (row.id.to_string(), row.title.to_string()))
        };
        let (id, title) = latest(&s.sessions).or_else(|| {
            s.store
                .with_server_data(|sessions, _| latest(sessions))
                .flatten()
        })?;
        if super::scope(s, &id).is_err() {
            return None;
        }
        Some(
            opencode_agent_7777_rs::recent(p, key, name, &title).on_press(
                move |s: &mut App, tx: &mut rune::Tx| {
                    if super::scope(s, &id).is_ok() {
                        super::open_link(s, id.clone(), tx);
                        super::poll_open(s, tx);
                    }
                },
            ),
        )
    })
    .collect()
}

// Hydration can restore an agent draft before the composer is in the focus
// tree. Make one request on the first ready route, respecting another focus.
pub(super) fn initial_focus(s: &mut App, tx: &mut rune::Tx) {
    if s.kernel.slots.untracked(&super::WINDOW).draft_checked
        || !s.pages.has_pool() || crate::launch::waiting(s)
    {
        return;
    }
    s.kernel.slots.get_mut(&super::WINDOW).draft_checked = true;
    if let crate::Route::Draft(id) = &*s.route
        && matches!(owner(id), Some("7777" | "cybros-bi"))
        && draft_in_scope(id, s.draft_dir()) && tx.focused().is_none()
        && !s.settings_open() && !s.composer.is_composing()
        && crate::auto_focus_composer(tx) && super::boundary::live()
    {
        s.focus_composer(tx);
    }
}

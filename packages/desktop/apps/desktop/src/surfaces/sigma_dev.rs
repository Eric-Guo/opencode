//! Opt-in local UI development against an authenticated, already-running OpenCode service.

use std::sync::OnceLock;

use opencode_desktop_tab_rs::Intent;
use opencode_kit::{client::Server, local_service};
use rune::{El, Tx};

use crate::palette::Pal;
use crate::pickers::{Kind, PickerHost};
use crate::{App, Route};

static SERVER: OnceLock<Server> = OnceLock::new();

pub(crate) fn enter() {
    if let Err(reason) = init() {
        eprintln!("opencode-rune: {reason}");
        std::process::exit(2);
    }
}

fn init() -> Result<(), &'static str> {
    if !crate::flag("--sigma-dev") {
        return Ok(());
    }
    if !cfg!(debug_assertions) {
        return Err("--sigma-dev requires a debug build");
    }
    if crate::arg("--server").is_some()
        || std::env::var_os("OPENCODE_SERVER_URL").is_some_and(|url| !url.is_empty())
        || crate::flag("--fixture")
        || crate::demo::requested()
    {
        return Err("--sigma-dev requires a live connection from the supplied registration file");
    }
    let file =
        crate::arg("--sigma-dev").ok_or("Pass a service registration file to --sigma-dev")?;
    let text =
        std::fs::read_to_string(file).map_err(|_| "Could not read the service registration")?;
    let service = local_service::parse_service_json(&text)
        .ok_or("The service registration must specify a loopback HTTP endpoint")?;
    let password = service
        .password
        .ok_or("The service registration must contain a password")?;
    opencode_kit::model::enable_generated_files();
    SERVER
        .set(Server::anonymous(&service.base).with_password(&password))
        .map_err(|_| "The dev service was already initialized")
}

pub(crate) fn server() -> Option<&'static Server> {
    SERVER.get()
}

pub(crate) fn rail(p: &Pal) -> Option<El> {
    server()?;
    let zh = opencode_i18n::locale().id().starts_with("zh");
    Some(opencode_desktop_tab_rs::conversation_rail(
        p,
        zh,
        &["opencode", "7777", "cybros-bi"],
        |intent, button| {
            button.on_press(move |s: &mut App, tx: &mut Tx| match intent {
                _ if s.composer.is_composing() => (),
                Intent::Home => s.open_home(tx),
                Intent::Agent | Intent::Bi => {
                    let agent = if matches!(intent, Intent::Bi) { "cybros-bi" } else { "7777" };
                    if crate::servers::runtime::active(s).is_sidecar()
                        && let Some(session) = s
                            .sessions
                            .iter()
                            .filter(|row| {
                                row.agent.as_str() == agent
                                    && row.parent.is_none()
                                    && !row.is_archived()
                            })
                            .max_by_key(|row| row.updated)
                    {
                        let id = session.id.to_string();
                        s.open(&id, tx);
                        return;
                    }
                    new_conversation(s, tx, agent);
                }
                Intent::New(agent) => new_conversation(s, tx, agent),
                _ => (),
            })
        },
    ))
}

fn new_conversation(s: &mut App, tx: &mut Tx, agent: &str) {
    if !crate::servers::runtime::active(s).is_sidecar() {
        crate::status_toast::fail(
            s,
            "Select the dev server",
            "This tab uses the registered local service.",
        );
        return;
    }
    if !s
        .composer_ext
        .pickers
        .catalog
        .agents
        .iter()
        .any(|name| name == agent)
    {
        crate::status_toast::fail(
            s,
            "Agent unavailable",
            format!("The dev server has not listed {agent} for this location."),
        );
        return;
    }
    s.close_settings();
    *s.opening = None;
    s.open_draft_for(agent);
    crate::view::sidebar::rows::start_at_top(s, tx);
    if s.apply_selection_for(Kind::Agent, agent) {
        s.focus_composer(tx);
    }
}

pub(crate) fn agent_name(s: &App, id: &str) -> Option<&'static str> {
    server()?;
    if !crate::servers::runtime::active(s).is_sidecar() || s.displayed_session(id) != Some(id) {
        return None;
    }
    match s.session(id)?.agent.as_str() {
        "7777" => Some("7777"),
        "cybros-bi" => Some("Cybros BI"),
        _ => None,
    }
}

pub(crate) fn page(s: &App, p: &Pal, id: &str, name: &'static str, conversation: El) -> El {
    let status = opencode_agent_7777_rs::Status {
        name,
        messages: s.transcripts.get(id).map_or(0, |row| row.messages.len()),
        cost: s.session(id).map(|row| row.cost),
        busy: s.session_executing(id),
        visits: None,
    };
    let session = id.to_owned();
    opencode_agent_7777_rs::page(p, status, conversation, |button| {
        button.on_press(move |s: &mut App, tx: &mut Tx| {
            if matches!(&*s.route, Route::Session { id, .. } if id == &session)
                && agent_name(s, &session) == Some(name)
                && !s.settings_open()
            {
                s.focus_composer(tx);
            }
        })
    })
}

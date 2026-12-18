//! Offer a blank session when Kimi promotes another connection.

use opencode_api::generated::{ConnectionInfo, EventKind, V2Event};
use opencode_tui_ui::dialog::{DIALOG_INSET, DialogButton, DialogButtons, layout_view};
use opencode_util::time::Zone;
use std::collections::HashSet;

use crate::prelude::*;

pub(super) fn listen(tui: &Tui, id: SessionID) -> Disposer {
    let shown = RefCell::new(HashSet::new());
    crate::features::events::subscribe(tui, [EventKind::SessionStepFailed], move |tui, event| {
        let V2Event::SessionStepFailed(event) = event else { return };
        let failure = &event.data;
        if failure.session_id != id {
            return;
        }
        let Some(recovery) = &failure.error.recovery else { return };
        if recovery.r#type != "connection-fallback" || !shown.borrow_mut().insert(failure.assistant_message_id.clone())
        {
            return;
        }
        let previous = label(&recovery.previous);
        let promoted = label(&recovery.promoted);
        let until = Zone::Local
            .at(recovery.unavailable_until)
            .map_or_else(|| "Invalid Date".to_owned(), |date| date.locale_string());
        let message = format!(
            "{previous} reached Kimi's five-hour rolling limit and is unavailable until {until}. {promoted} is now selected. Start a blank session with the same model?"
        );
        let key = format!("{}:{}", id.0, failure.assistant_message_id.0);
        let new_session = Rc::new(bind!(tui, |tui| {
            tui.keymap.dispatch("session.new", None);
            tui.dialogs.clear();
        }));
        tui.dialogs.replace(
            move |cx| {
                let dialogs = cx.dialogs.clone();
                let buttons = DialogButtons::new(
                    cx,
                    vec![
                        DialogButton { label: "stay".into(), run: Rc::new(move || dialogs.clear()) },
                        DialogButton { label: "new session".into(), run: new_session.clone() },
                    ],
                    0,
                );
                let select = |key: &str, index: usize| {
                    let buttons = buttons.clone();
                    TuiCommand::inline(key, move |_, _| {
                        if buttons.active() != index {
                            buttons.step(1);
                        }
                    })
                };
                let active = buttons.clone();
                cx.layer(KeymapLayer::new(vec![
                    select("left", 0),
                    select("right", 1),
                    TuiCommand::inline("return", move |_, _| active.run()),
                ]));
                layout_view(
                    cx,
                    &header(cx, HeaderProps::new("Kimi account switched")),
                    &Text::new(&cx.app, message.as_str()).fg(cx.theme.text.muted),
                    Some(&buttons.view),
                    DIALOG_INSET,
                    1,
                )
            },
            None,
            DialogOptions::default().key(key),
        );
    })
}

fn label(connection: &ConnectionInfo) -> &str {
    match connection {
        ConnectionInfo::Env(env) => &env.name,
        ConnectionInfo::Credential(credential) => &credential.label,
        ConnectionInfo::Unknown(_) => "Unknown connection",
    }
}

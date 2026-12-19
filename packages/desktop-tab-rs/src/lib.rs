#![forbid(unsafe_code)]

use opencode_ui::palette::Pal;
use rune::{El, col, row, text};

#[derive(Clone, Copy)]
pub enum Intent {
    Bi,
    End,
    Keep,
    Relaunch,
    Handoff,
    Agent,
    Desk,
}

#[derive(Clone, Copy)]
pub enum Retention {
    Retain,
    Release,
}

pub fn retention(preview_retain: bool) -> Retention {
    if preview_retain {
        Retention::Retain
    } else {
        Retention::Release
    }
}

pub const LOCKED: &str = "Locked · Sign in with a verified account";

pub fn rail(p: &Pal, keep: bool, bind: impl Fn(Intent, El) -> El) -> El {
    let entry = |key: &str, label: &str| {
        row()
            .key(key)
            .role("button")
            .label(label)
            .w_full()
            .h(28.0)
            .px(8.0)
            .radius(6.0)
            .hover(p.hover)
            .center_y()
            .child(text(label).color(p.text))
    };
    col()
        .key("sigma-rail")
        .w_full()
        .child(bind(Intent::Agent, entry("sigma-agent", "7777")))
        .child(bind(Intent::Bi, entry("sigma-bi", "Cybros BI")))
        .child(bind(Intent::Desk, entry("sigma-desk", TITLE)))
        .child(bind(
            Intent::Keep,
            entry(
                "sigma-keep",
                if keep {
                    "Keep running · On"
                } else {
                    "Keep running · Off"
                },
            ),
        ))
        .child(bind(
            Intent::Relaunch,
            entry("sigma-relaunch", "Relaunch via owner"),
        ))
        .child(bind(
            Intent::Handoff,
            entry("sigma-handoff", "Prepare service handoff"),
        ))
        .child(bind(Intent::End, entry("sigma-end", "End account session")))
}

pub fn desk(p: &Pal, count: u64, visits: u32, bind: impl FnOnce(El) -> El) -> El {
    let button = row()
        .key("sigma-note")
        .role("button")
        .label("Add local note")
        .h(36.0)
        .px(12.0)
        .center_y()
        .radius(6.0)
        .fill(p.pressed)
        .hover(p.hover)
        .child(text("Add local note").color(p.text));
    col()
        .key("sigma-notes")
        .w_full()
        .grow(1.0)
        .px(24.0)
        .py(24.0)
        .gap(12.0)
        .child(text(TITLE).color(p.text))
        .child(text(format!("Local notes · {count}   |   Visit {visits}")).color(p.faint))
        .child(bind(button))
        .child(text("Managed sites unavailable").color(p.faint))
}

pub const TITLE: &str = "Workspace notes";

pub fn unavailable(p: &Pal) -> El {
    row()
        .key("sigma-note")
        .role("button")
        .label("Back to Home")
        .h(36.0)
        .px(12.0)
        .center_y()
        .hover(p.hover)
        .child(text("Workspace notes unavailable · Back to Home").color(p.text))
}

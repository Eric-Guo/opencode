#![forbid(unsafe_code)]

use opencode_ui::palette::Pal;
use rune::{El, col, row, text};

#[derive(Clone, Copy)]
pub enum Intent {
    Destination(&'static str),
    End,
    Exit,
    Proxy,
    Keep,
    Handoff,
}

pub const LOCKED: &str = "Locked · Sign in with a verified account";
pub const MISSING: &str = "SigmaAgents needs a compatible browser engine and the bundled WebUI. Open Electron to continue.";

pub fn rail<'a>(
    p: &Pal,
    keep: bool,
    proxy: Option<&str>,
    tabs: impl Iterator<Item = (&'static str, &'a str)>,
    bind: impl Fn(Intent, El) -> El,
) -> El {
    let entry = |intent, key: &str, label: &str| {
        bind(
            intent,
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
                .child(text(label).color(p.text)),
        )
    };
    let mut rail = col().key("sigma-rail").w_full();
    for (id, label) in tabs {
        rail = rail.child(entry(Intent::Destination(id), id, label));
    }
    if let Some(label) = proxy {
        rail = rail.child(entry(Intent::Proxy, "sigma-proxy", label));
    }
    rail.child(entry(
        Intent::Keep,
        "sigma-keep",
        if keep {
            "Keep running · On"
        } else {
            "Keep running · Off"
        },
    ))
    .child(entry(
        Intent::Handoff,
        "sigma-handoff",
        "Prepare service handoff",
    ))
    .child(entry(
        Intent::Exit,
        "sigma-exit",
        "Exit without signing out",
    ))
    .child(entry(Intent::End, "sigma-end", "End account session"))
}

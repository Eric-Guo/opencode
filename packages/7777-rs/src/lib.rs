#![forbid(unsafe_code)]

#[cfg(feature = "charts")]
pub mod chart;

use opencode_ui::palette::Pal;
use rune::{El, col, row, text};

pub struct Status {
    pub messages: usize,
    pub busy: bool,
    pub visits: Option<u32>,
}

pub fn page(p: &Pal, live: Status, session: El, bind_focus: impl FnOnce(El) -> El) -> El {
    let focus = row()
        .key("sigma-focus")
        .role("button")
        .label("Focus composer")
        .center_y()
        .px(8.0)
        .h(26.0)
        .radius(5.0)
        .hover(p.hover)
        .child(text("Focus composer").color(p.text));
    let status = if live.busy { "Working" } else { "Ready" };
    let mut label = format!("7777  ·  {status}  ·  {} messages", live.messages);
    if let Some(visits) = live.visits {
        use std::fmt::Write;
        let _ = write!(label, "  ·  visit {visits}");
    }
    col()
        .key("sigma-page")
        .w_full()
        .grow(1.0)
        .child(
            row()
                .key("sigma-status")
                .w_full()
                .h(36.0)
                .px(12.0)
                .center_y()
                .gap(12.0)
                .child(text(label).color(p.faint))
                .child(bind_focus(focus)),
        )
        .child(session)
}

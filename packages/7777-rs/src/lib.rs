#![forbid(unsafe_code)]

use opencode_ui::palette::Pal;
use rune::{El, col, row, text};

pub struct Status {
    pub name: &'static str,
    pub messages: usize,
    pub cost: Option<f64>,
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
    let mut label = format!("{}  ·  {status}  ·  {} messages", live.name, live.messages);
    if let Some(visits) = live.visits {
        use std::fmt::Write;
        let _ = write!(label, "  ·  visit {visits}");
    }
    if let Some(cost) = live.cost.filter(|cost| cost.is_finite() && *cost >= 0.0) {
        use std::fmt::Write;
        let _ = write!(label, "  ·  ${cost:.6}");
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

/// Most recent conversation for each agent, including imported histories
/// without a locally observed prompt. Navigation stays with the host.
pub fn recent(p: &Pal, key: &str, name: &str, title: &str) -> El {
    let label = format!("{name} · {title}");
    row()
        .key(key)
        .role("button")
        .label(&label)
        .w_full()
        .h(24.0)
        .px(8.0)
        .radius(6.0)
        .center_y()
        .hover(p.hover)
        .child(text(label).color(p.muted).truncate())
}

/// One nonnegative series on a shared, zero-based scale.
pub fn bars(p: &Pal, labels: &[String], values: &[f64]) -> El {
    let top = values.iter().copied().fold(0.0_f64, f64::max).ceil().max(1.0);
    let column = |label: &String, value: &f64| {
        let height = (120.0 * value / top) as f32;
        col()
            .grow(1.0)
            .w(0.0)
            .label(format!("{label} · {value}"))
            .child(rune::el().h(120.0 - height))
            .child(text(value.to_string()).color(p.text).truncate())
            .child(rune::el().h(height).w_full().fill(p.accent))
            .child(rune::el().w_full().h(1.0).fill(p.muted))
            .child(text(label.clone()).color(p.muted).truncate())
    };
    let axis = col()
        .child(text(top.to_string()).color(p.muted))
        .child(rune::el().h(120.0))
        .child(text("0").color(p.muted));
    row()
        .role("figure")
        .label("Bar chart")
        .w_full()
        .px(12.0)
        .py(14.0)
        .gap(6.0)
        .child(axis)
        .child(rune::el().w(1.0).h(140.0).fill(p.muted))
        .children(labels.iter().zip(values).map(|(name, v)| column(name, v)))
}

//! Native, read-only decoration of a settled 7777 reply. No client or plugin calls.
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;
use std::rc::Rc;

use opencode_agent_7777_rs::chart;
use opencode_kernel::Slot;
use opencode_ui::focus::FocusExt;
use rune::{El, Tracked, Tx, col, row, text};
use session_view::style::ReplyFrame;

use crate::palette::{Pal, kit};
use crate::{App, Source};

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct Key {
    session: u64,
    row: u64,
    source: u64,
}

#[derive(Clone, Copy, Default, Hash, PartialEq, Eq)]
enum Panel {
    #[default]
    Closed,
    Table(Key),
    Source(Key),
}

#[derive(Clone, Copy, Default, Hash, PartialEq, Eq)]
enum Pointer {
    #[default]
    Outside,
    Band(Key, usize),
}

enum Event {
    Inspect(Key, Option<usize>),
    Toggle(Panel),
}

// One disclosure and one pointer per window. No retained message text or
// per-session map. The state is only visible to the matching card.
#[derive(Clone, Copy, Default, Hash, PartialEq, Eq)]
struct State {
    panel: Panel,
    pointer: Pointer,
}

static STATE: Slot<State> = Slot::new();

impl State {
    fn step(&mut self, event: Event) {
        match event {
            Event::Inspect(key, Some(i)) => self.pointer = Pointer::Band(key, i),
            Event::Inspect(key, None) => {
                if matches!(self.pointer, Pointer::Band(k, _) if k == key) {
                    self.pointer = Pointer::Outside;
                }
            }
            Event::Toggle(next) => {
                self.panel = if self.panel == next {
                    Panel::Closed
                } else {
                    next
                };
            }
        }
    }

    fn scoped(self, matches: impl Fn(Key) -> bool) -> Self {
        Self {
            panel: match self.panel {
                Panel::Table(k) | Panel::Source(k) if matches(k) => self.panel,
                _ => Panel::Closed,
            },
            pointer: match self.pointer {
                Pointer::Band(k, _) if matches(k) => self.pointer,
                _ => Pointer::Outside,
            },
        }
    }
}

fn hash(value: impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    h.finish()
}

pub(super) fn session_stamp(app: &App, sid: &str) -> u64 {
    stamp(app, sid, |key| key.session)
}

pub(super) fn row_stamp(app: &App, row: &str) -> u64 {
    stamp(app, row, |key| key.row)
}

fn stamp(app: &App, scope: &str, select: fn(Key) -> u64) -> u64 {
    let Some(state) = app.kernel.slots.try_untracked(&STATE) else {
        return 0;
    };
    let id = hash(scope);
    let local = state.scoped(|k| select(k) == id);
    if local == State::default() {
        0
    } else {
        hash(local)
    }
}

pub(super) fn frame(
    app: &App,
    sid: &str,
    row_key: &str,
    agent: Option<&str>,
    src: &str,
) -> Option<ReplyFrame> {
    if agent != Some("7777") {
        return None;
    }
    let session = app.session_untracked(sid)?;
    let dir = Path::new(session.directory.as_str());
    if session.agent.as_str() != "7777" || !dir.ends_with("agent7777") {
        return None;
    }
    match Tracked::untracked(&app.source) {
        Source::Fixture if crate::flag("--fixture") => {}
        Source::Live { .. }
            if crate::launch::supervised::active()
                && crate::arg("--directory").is_some_and(|root| dir == Path::new(&root)) => {}
        _ => return None,
    }
    let (source, data) = chart::recognize(src)?;
    let key = Key {
        session: hash(sid),
        row: hash(row_key),
        source: hash(source),
    };
    let state = app
        .kernel
        .slots
        .try_untracked(&STATE)
        .copied()
        .unwrap_or_default()
        .scoped(|k| k == key);
    // Rune can normalize Markdown. Only decorate a verbatim match, so the
    // existing code card copies the exact bytes that we validated.
    let original: Rc<str> = Rc::from(source);
    Some(ReplyFrame {
        revision: hash((key, state)),
        render: Rc::new(move |p, block, card| {
            if block.language != Some("echarts") || block.source != original.as_ref() {
                return card;
            }
            view(p, key, state, &data, card)
        }),
    })
}

fn view(p: &Pal, key: Key, state: State, data: &chart::BarChart, card: El) -> El {
    let k = kit(p);
    let caption = format!("{}（{}）", data.name, data.unit);
    let mut chart = rune_kit::BarChart::new(format!("bars-{:x}", key.row))
        .label(format!("{} · {caption}", data.title))
        .color(p.v2.icon_accent)
        .height(156.0)
        .hovered(match state.pointer {
            Pointer::Band(_, i) => Some(i),
            Pointer::Outside => None,
        })
        .on_hover(move |s: &mut App, i| {
            s.kernel
                .slots
                .get_or_default(&STATE)
                .step(Event::Inspect(key, i));
        });
    for (category, value) in &data.bars {
        chart = chart.bar(category.clone(), *value as f32);
    }
    let button = |id: &'static str, name: &'static str, panel: Panel| {
        let selected = state.panel == panel;
        row()
            .key(id)
            .role("button")
            .label(name)
            .expanded(selected)
            .focus_default(p)
            .px(10.0)
            .h(28.0)
            .center()
            .radius(6.0)
            .fill(if selected { p.pressed } else { p.bg_base })
            .border(1.0, p.border_muted)
            .hover(p.hover)
            .press(p.pressed)
            .child(text(name).font(k.ty.ui_medium).color(p.text))
            .on_press(move |s: &mut App, _: &mut Tx| {
                s.kernel
                    .slots
                    .get_or_default(&STATE)
                    .step(Event::Toggle(panel));
            })
    };
    let mut body = col()
        .w_full()
        .gap(6.0)
        .px(14.0)
        .py(12.0)
        .border(1.0, p.border_muted)
        .radius(8.0)
        .child(
            text(data.title.clone())
                .font(k.ty.body_medium)
                .color(p.text),
        )
        .child(text(caption.clone()).font(k.ty.small).color(p.faint))
        .child(chart.build(&k))
        .child(
            row()
                .gap(8.0)
                .pt(6.0)
                .child(button("chart-data", "数据表", Panel::Table(key)))
                .child(button(
                    "chart-source",
                    if matches!(state.panel, Panel::Source(_)) {
                        "隐藏源码"
                    } else {
                        "查看源码"
                    },
                    Panel::Source(key),
                )),
        );
    if matches!(state.panel, Panel::Table(_)) {
        let mut table = col()
            .key("chart-table")
            .role("table")
            .label(caption)
            .w_full();
        for (index, (category, value)) in data.bars.iter().enumerate() {
            let amount = format!("{value} {}", data.unit);
            table = table.child(
                row()
                    .key(format!("data-{index}"))
                    .role("row")
                    .label(format!("{category} · {amount}"))
                    .w_full()
                    .gap(10.0)
                    .py(6.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], p.border_muted)
                    .child(
                        text(category.clone())
                            .role("cell")
                            .font(k.ty.ui)
                            .color(p.text)
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(text(amount).role("cell").font(k.ty.ui_medium).color(p.text)),
            );
        }
        body = body.child(table);
    }
    // Keep the control paths stable so opening the source retains keyboard focus.
    col()
        .w_full()
        .gap(8.0)
        .child(body)
        .children(matches!(state.panel, Panel::Source(_)).then_some(card))
}

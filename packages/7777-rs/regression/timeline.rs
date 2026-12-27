//! Offline integration host. Use the real Rune runtime, session-view, desktop
//! chart adapter and 7777 parser, with no application service or plugin VM.
use opencode_kit::model::{Assistant, Message, Transcript, parse_messages};
use palette::Pal;
use rune::{Cx, El, Env, Runtime, Tracked, text};
use rune_knobs::Knobs;
use session_view::{TimelineHost, ViewState, palette, style::ReplyFrame};
use std::cell::Cell;

#[path = "../../desktop/apps/desktop/src/shell/view/session/host/charts.rs"]
mod charts;

const ID: &str = "ses_chart";
const BODY: &str = include_str!("chart.json");
fn fence() -> String {
    format!("```echarts\n{}\n```", BODY.trim_end())
}

#[derive(Default)]
struct Kernel {
    slots: opencode_kernel::StateSlots,
}

enum Source {
    Fixture,
    Live {},
    Other,
}
fn flag(name: &str) -> bool {
    name == "--fixture"
}
fn arg(_: &str) -> Option<String> {
    None
}
mod launch {
    pub mod supervised {
        pub fn active() -> bool {
            false
        }
    }
}

struct Session {
    agent: String,
    directory: String,
}
struct App {
    source: Tracked<Source>,
    kernel: Kernel,
    session: Option<Session>,
    knobs: Knobs,
    view: ViewState,
    talk: Transcript,
    busy: bool,
    version: u64,
    hits: Cell<usize>,
    frames: Cell<usize>,
}
impl App {
    fn session_untracked(&self, id: &str) -> Option<&Session> {
        assert_eq!(id, ID);
        self.session.as_ref()
    }
    fn reply(&mut self) -> &mut Assistant {
        let Message::Assistant(a) = &mut self.talk.messages[1] else {
            panic!()
        };
        a
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Plugin {
    None,
    Claim,
    Decline,
    Action,
}
thread_local! {
    static PLUGIN: Cell<Plugin> = const { Cell::new(Plugin::None) };
    static CALLS: Cell<usize> = const { Cell::new(0) };
}

impl TimelineHost for App {
    fn clock(&self) -> f64 {
        10.
    }
    fn knobs(&self) -> &Knobs {
        &self.knobs
    }
    fn active_session_id(&self) -> Option<&str> {
        Some(ID)
    }
    fn transcript(&self, _: &str) -> Option<&Transcript> {
        Some(&self.talk)
    }
    fn transcript_version(&self, _: &str) -> Option<u64> {
        Some(self.version)
    }
    fn record_cache_lookup(&self, hit: bool) {
        if hit {
            self.hits.set(self.hits.get() + 1)
        }
    }
    fn is_session_live(&self, _: &str) -> bool {
        self.busy
    }
    fn session_directory(&self, _: &str) -> Option<&str> {
        self.session.as_ref().map(|s| s.directory.as_str())
    }
    fn code_wrap_session_stamp(&self, session: &str) -> u64 {
        charts::session_stamp(self, session)
    }
    fn code_wrap_row_info(&self, row: &str) -> (u64, bool) {
        (charts::row_stamp(self, row), false)
    }
    fn reply_code_enabled(&self, session: &str, agent: Option<&str>) -> bool {
        charts::eligible(self, session, agent)
    }
    fn reply_code_frame(&self, sid: &str, row: &str, src: &str) -> Option<ReplyFrame> {
        self.frames.set(self.frames.get() + 1);
        charts::frame(self, sid, row, src)
    }
    fn has_markdown_code_blocks() -> bool {
        matches!(PLUGIN.get(), Plugin::Claim | Plugin::Decline)
    }
    fn may_match_markdown_code_block(lang: &str) -> bool {
        lang == "echarts" && Self::has_markdown_code_blocks()
    }
    fn markdown_code_block(_: &Pal, lang: &str, _: &str, _: &str, _: bool) -> Option<El> {
        assert_eq!(lang, "echarts");
        CALLS.set(CALLS.get() + 1);
        (PLUGIN.get() == Plugin::Claim).then(|| text("plugin").key("claimed"))
    }
    fn code_block_actions(_: &Pal, _: Option<&str>, _: &str) -> Vec<El> {
        if PLUGIN.get() == Plugin::Action {
            vec![text("action").key("extra-action")]
        } else {
            vec![]
        }
    }
    session_view::delegate_view_state!(view);
}

fn build(src: &str) -> App {
    let messages = parse_messages(&serde_json::json!({"data":[
        {"type":"user","id":"msg_prompt","time":{"created":1},"text":"请汇总图纸。"},
        {"type":"assistant","id":"msg_report","agent":"7777","time":{"created":2,"completed":3},"content":[{"type":"text","text":src}]}
    ]}));
    App {
        source: Tracked::new(Source::Fixture),
        kernel: Kernel::default(),
        session: Some(Session {
            agent: "7777".into(),
            directory: "/fixture/agent7777".into(),
        }),
        knobs: Knobs::default(),
        view: ViewState::default(),
        talk: Transcript::new(ID.into(), messages),
        busy: false,
        version: 1,
        hits: Cell::new(0),
        frames: Cell::new(0),
    }
}
fn mount(app: App) -> Runtime<App> {
    fn view(s: &App, cx: &mut Cx<App>) -> El {
        cx.web_focus();
        session_view::read_only(s, &palette::pal(false), ID, Some(&s.talk))
    }
    let mut runtime = Runtime::new(app, view, (1080., 1150.), Env::new(false, 1.));
    runtime.set_tab_visits_controls(true);
    runtime
}
fn count(rt: &Runtime<App>, key: &str) -> usize {
    rt.elements()
        .iter()
        .filter(|e| e.key.as_deref() == Some(key))
        .count()
}
fn draw(rt: &mut Runtime<App>, expected: usize) {
    rt.invalidate();
    rt.frame(0.016);
    rt.settle_all();
    rt.frame(0.016);
    assert_eq!(count(rt, "chart-data"), expected);
}

mod fences;
mod mounted;
mod parser;
mod plugins;

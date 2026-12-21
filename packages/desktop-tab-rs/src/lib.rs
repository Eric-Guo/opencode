#![forbid(unsafe_code)]

use opencode_ui::palette::Pal;
use rune::{El, col, row, text};

#[derive(Clone, Copy)]
pub enum Intent {
    New(&'static str),
    Home,
    Preferences,
    Cancel,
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

pub const SETTINGS: &str = "SigmaAgents settings";

pub fn rail(p: &Pal, keep: bool, zh: bool, tabs: &[&str], bind: impl Fn(Intent, El) -> El) -> El {
    rail_contents(p, Some(keep), zh, tabs, bind)
}

pub fn conversation_rail(p: &Pal, zh: bool, tabs: &[&str], bind: impl Fn(Intent, El) -> El) -> El {
    rail_contents(p, None, zh, tabs, bind)
}

fn rail_contents(
    p: &Pal,
    managed_keep_running: Option<bool>,
    zh: bool,
    tabs: &[&str],
    bind: impl Fn(Intent, El) -> El,
) -> El {
    let name = |en: &'static str, cn: &'static str| if zh { cn } else { en };
    let entry = |key: &str, label: &str, action: Option<Intent>| {
        let item = row()
            .key(key)
            .role(if action.is_some() { "button" } else { "text" })
            .label(label)
            .w_full()
            .h(23.0)
            .px(8.0)
            .radius(6.0)
            .center_y()
            .child(text(label).color(if action.is_some() { p.text } else { p.faint }));
        match action {
            Some(intent) => bind(intent, item.hover(p.hover)),
            None => item,
        }
    };
    let mut rail = col().key("sigma-rail").w_full();
    for id in tabs {
        let (key, label, action) = match *id {
            "opencode" => ("sigma-home", "OpenCode", Some(Intent::Home)),
            "7777" => ("sigma-agent", "7777", Some(Intent::Agent)),
            "cybros-bi" => ("sigma-bi", "Cybros BI", Some(Intent::Bi)),
            "archx" => ("sigma-archx", "ArchX · Electron", None),
            "worktime" => ("sigma-worktime", "Worktime · Electron", None),
            "plm-meeting" => (
                "sigma-meeting",
                name("PLM Meeting · Unavailable", "PLM 会议 · 暂不可用"),
                None,
            ),
            "nexus-ui" => (
                "sigma-nexus",
                name("Nexus · Unavailable", "Nexus · 暂不可用"),
                None,
            ),
            "inspiration" => ("sigma-inspiration", "Inspiration · Electron", None),
            "plm" => ("sigma-plm", "PLM · Electron", None),
            _ => continue,
        };
        rail = rail.child(entry(key, label, action));
        if let Some((key, agent)) = match *id {
            "7777" => Some(("sigma-new-agent", "7777")),
            "cybros-bi" => Some(("sigma-new-bi", "cybros-bi")),
            "opencode" => Some(("sigma-new", "build")),
            _ => None,
        } {
            rail = rail.child(entry(
                key,
                name("+ New conversation", "+ 新建对话"),
                Some(Intent::New(agent)),
            ));
        }
    }
    let Some(keep) = managed_keep_running else {
        return rail;
    };
    rail.child(entry(
        "sigma-desk",
        name(TITLE, "工作区笔记"),
        Some(Intent::Desk),
    ))
    .child(entry(
        "sigma-preferences",
        name(SETTINGS, "SigmaAgents 设置"),
        Some(Intent::Preferences),
    ))
    .child(entry(
        "sigma-keep",
        if keep {
            name("Keep running · On", "后台运行 · 开")
        } else {
            name("Keep running · Off", "后台运行 · 关")
        },
        Some(Intent::Keep),
    ))
    .child(entry(
        "sigma-relaunch",
        name("Relaunch via owner", "由启动器重新启动"),
        Some(Intent::Relaunch),
    ))
    .child(entry(
        "sigma-handoff",
        name("Prepare service handoff", "准备服务交接"),
        Some(Intent::Handoff),
    ))
    .child(entry(
        "sigma-cancel",
        name("Exit without signing out", "退出并保持登录"),
        Some(Intent::Cancel),
    ))
    .child(entry(
        "sigma-end",
        name("End account session", "退出登录"),
        Some(Intent::End),
    ))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OptionId {
    Image,
    Search,
    Fetch,
    Proxy,
    Nexus,
    Speech,
}

pub struct Setting {
    pub id: OptionId,
    pub saved: String,
    pub effective: String,
    pub next: Option<String>,
}

pub fn settings(
    p: &Pal,
    zh: bool,
    rows: &[Setting],
    status: &str,
    bind: impl Fn(Option<OptionId>, El) -> El,
) -> El {
    use OptionId::*;
    let name = |en: &'static str, cn: &'static str| if zh { cn } else { en };
    let button = |key: &str, label: &str| {
        row()
            .key(key)
            .role("button")
            .label(label)
            .px(10.0)
            .h(28.0)
            .center_y()
            .radius(6.0)
            .fill(p.pressed)
            .hover(p.hover)
            .child(text(label).color(p.text))
    };
    let mut panel = col()
        .key("sigma-settings")
        .w_full()
        .grow(1.0)
        .px(20.0)
        .py(20.0)
        .gap(10.0)
        .child(
            row()
                .center_y()
                .gap(16.0)
                .child(text(name(SETTINGS, "SigmaAgents 设置")).color(p.text))
                .child(bind(None, button("sigma-refresh", name("Refresh", "刷新")))),
        )
        .child(text(status).color(p.faint));
    for item in rows {
        let (id, label) = match item.id {
            Image => ("sigma-image", name("Image model", "图像模型")),
            Search => ("sigma-search", name("Web search", "网页搜索")),
            Fetch => ("sigma-fetch", name("Web fetch", "网页抓取")),
            Proxy => (
                "sigma-proxy",
                name("Proxy · next service start", "代理 · 下次启动生效"),
            ),
            Nexus => ("sigma-link", name("Nexus status", "Nexus 状态")),
            Speech => ("sigma-speech", name("Transcription", "语音转写")),
        };
        let mut line = row().center_y().gap(16.0).child(text(label).color(p.text));
        if let Some(next) = &item.next {
            line = line.child(bind(
                Some(item.id),
                button(id, &format!("{} {next}", name("Set", "设为"))),
            ));
        }
        panel = panel.child(
            col().gap(3.0).child(line).child(
                text(format!(
                    "{} {}   ·   {} {}",
                    name("Saved", "已保存"),
                    item.saved,
                    name("Effective", "当前生效"),
                    item.effective
                ))
                .color(p.faint),
            ),
        );
    }
    panel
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

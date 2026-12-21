//! One private document per activation. The VM never receives a password or a service URL.
//! A document has at most one partial upload and eight outstanding calls. Replies cross the
//! same bounded frame boundary, including SSE events and inline media.
use super::{
    App, Arc, EMBEDS, PLUGIN, WINDOW, Window, assets, boundary, destination, operations, routes,
};
use crate::plugin_host::native::embeds::{self, EmbedAction};
use serde::Deserialize;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

const LIMIT: usize = 32 << 20;
pub(super) struct Lease {
    pub agent: &'static str,
    pub directory: String,
    pub window: String,
    pub session: Option<String>,
    pub url: String,
    active: AtomicBool,
}

impl Lease {
    pub fn live(&self) -> bool {
        self.active.load(Ordering::Acquire)
            && boundary::live()
            && routes::draft_allowed(self.agent, &self.directory)
    }
}

enum Document {
    Opening,
    Ready { id: String, vm: u64, serial: u64 },
}

pub(super) struct Mount {
    pub lease: Arc<Lease>,
    document: Document,
    upload: Option<(u64, String)>,
    calls: Vec<(u64, Arc<AtomicBool>)>,
}

impl Drop for Mount {
    fn drop(&mut self) {
        self.lease.active.store(false, Ordering::Release);
    }
}

impl Mount {
    pub fn new(agent: &'static str, window: &str, session: Option<&str>) -> Option<Self> {
        if !boundary::live() || window.len() > 128 || window.is_empty() {
            return None;
        }
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).ok()?;
        let nonce = u128::from_ne_bytes(bytes);
        Some(Self {
            lease: Arc::new(Lease {
                agent,
                directory: routes::draft(agent)?,
                window: window.into(),
                session: session.map(str::to_owned),
                url: format!("{}/index.html#{nonce:032x}", assets::origin()?),
                active: AtomicBool::new(true),
            }),
            document: Document::Opening,
            upload: None,
            calls: Vec::new(),
        })
    }

    pub fn embed(&self) -> Option<&str> {
        match &self.document {
            Document::Opening => None,
            Document::Ready { id, .. } => Some(id),
        }
    }

    pub fn attached(&self, s: &App) -> bool {
        match &self.document {
            Document::Opening => true,
            Document::Ready { id, vm, .. } => valid(s, id, *vm, &self.lease),
        }
    }
}

fn valid(s: &App, id: &str, vm: u64, lease: &Lease) -> bool {
    destination(s) == Some(lease.agent)
        && s.window.id == lease.window
        && super::direct(s) == lease.session.as_deref()
        && rune::Tracked::untracked(&s.plugins).is_builtin_plugin(PLUGIN)
        && s.kernel
            .slots
            .untracked(&EMBEDS)
            .get_owned(PLUGIN, id)
            .is_some_and(|entry| {
                entry.vm_id == Some(vm)
                    && entry.phase.status() == "ready"
                    && entry.phase.url() == lease.url
            })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "camelCase")]
enum Frame {
    Part {
        id: u64,
        offset: usize,
        text: String,
        last: bool,
    },
    Cancel {
        id: u64,
    },
}

pub(crate) fn receive(s: &mut App, vm: Option<u64>, embed: String, frame: String) {
    let Some(vm) = vm else { return };
    let Window::Active(m) = s.kernel.slots.untracked(&WINDOW) else {
        return;
    };
    if frame.len() > 512 * 1024 || !valid(s, &embed, vm, &m.lease) || !m.lease.live() {
        return;
    }
    let Ok(frame) = serde_json::from_str::<Frame>(&frame) else {
        return;
    };
    let deliver = s.deliverer();
    let Window::Active(m) = s.kernel.slots.get_mut(&WINDOW) else {
        return;
    };
    if let Document::Ready { id, vm: owner, .. } = &m.document
        && (id != &embed || *owner != vm)
    {
        return;
    }
    if let Frame::Cancel { id } = frame {
        if let Some((_, active)) = m.calls.iter().find(|(call, _)| *call == id) {
            active.store(false, Ordering::Release);
        }
        if m.upload.as_ref().is_some_and(|(call, _)| *call == id) {
            m.upload = None;
        }
        return;
    }
    let Frame::Part {
        id,
        offset,
        text,
        last,
    } = frame
    else {
        return;
    };
    let serial = match &m.document {
        Document::Opening => 0,
        Document::Ready { serial, .. } => *serial,
    };
    if id <= serial || id > (1 << 53) || m.calls.len() >= 8 {
        return;
    }
    if offset == 0 {
        m.upload = Some((id, String::new()));
    }
    let Some((call, buf)) = &mut m.upload else {
        return;
    };
    if *call != id || buf.len() != offset || buf.len() + text.len() > LIMIT {
        return;
    }
    buf.push_str(&text);
    if !last {
        let bytes = buf.len();
        let url = m.lease.url.clone();
        deliver(Box::new(move |s, tx| {
            if let Window::Active(m) = s.kernel.slots.untracked(&WINDOW)
                && m.lease.url == url
                && m.lease.live()
                && valid(s, &embed, vm, &m.lease)
            {
                post(s, tx, embed, json!({"id": id, "ack": bytes}));
            }
        }));
        return;
    }
    let Some((_, data)) = m.upload.take() else {
        return;
    };
    let Ok(request) = serde_json::from_str::<operations::Call>(&data) else {
        return;
    };
    if matches!(m.document, Document::Opening) != request.bootstrap() {
        return;
    }
    m.document = Document::Ready {
        id: embed.clone(),
        vm,
        serial: id,
    };
    let lease = m.lease.clone();
    let active = Arc::new(AtomicBool::new(true));
    m.calls.push((id, active.clone()));
    std::thread::spawn(move || {
        let current = || active.load(Ordering::Acquire) && lease.live();
        let mut send = |status: u16,
                        body: &[u8],
                        event: bool,
                        session: Option<&str>|
         -> Option<()> {
            if body.len() > LIMIT {
                return None;
            }
            let text = std::str::from_utf8(body).ok()?;
            let mut start = 0;
            loop {
                if !current() {
                    return None;
                }
                let end = text.floor_char_boundary((start + 96 * 1024).min(text.len()));
                let last = end == text.len();
                let payload = json!({"id":id,"status":status,"text":&text[start..end],"last":last,"event":event});
                let owner = lease.clone();
                let key = embed.clone();
                let target = session.map(str::to_owned);
                let running = active.clone();
                let (ack, wait) = mpsc::sync_channel(1);
                deliver(Box::new(move |s, tx| {
                    if let Window::Active(m) = s.kernel.slots.untracked(&WINDOW)
                        && Arc::ptr_eq(&owner, &m.lease)
                        && running.load(Ordering::Acquire)
                        && valid(s, &key, vm, &owner)
                        && owner.live()
                        && target
                            .as_ref()
                            .is_none_or(|sid| routes::family(sid) == Some(owner.agent))
                    {
                        post(s, tx, key, payload);
                        let _delivered = ack.send(());
                    }
                }));
                wait.recv_timeout(Duration::from_secs(5)).ok()?;
                if last {
                    return Some(());
                }
                start = end;
            }
        };
        if operations::run(&lease, request, &current, &mut send).is_none() && current() {
            let _ = send(403, br#"{"error":"Access unavailable"}"#, false, None);
        }
        deliver(Box::new(move |s, _| {
            if let Window::Active(m) = s.kernel.slots.get_mut(&WINDOW)
                && Arc::ptr_eq(&m.lease, &lease)
            {
                m.calls.retain(|(seq, _)| *seq != id);
            }
        }));
    });
}

fn post(s: &mut App, tx: &mut rune::Tx, id: String, frame: serde_json::Value) {
    embeds::apply_action(
        s,
        &PLUGIN.into(),
        EmbedAction::PostMessage {
            id,
            payload_json: frame.to_string(),
        },
        tx,
    );
}

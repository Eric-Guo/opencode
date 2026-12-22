//! One private document per activation. The VM never receives a password or a service URL.
//! A document has at most one partial upload and eight outstanding calls. Replies cross the
//! same bounded frame boundary, including SSE events and inline media.
use super::lifecycle::Departure;
use super::{
    App, Arc, EMBEDS, PLUGIN, WINDOW, Window, assets, boundary, destination, operations, routes,
};
use crate::plugin_host::native::embeds::{self, EmbedAction};
use serde::Deserialize;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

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
        if !self.active.load(Ordering::Acquire) {
            return false;
        }
        if !boundary::live() || !routes::draft_allowed(self.agent, &self.directory) {
            self.active.store(false, Ordering::Release);
            return false;
        }
        self.active.load(Ordering::Acquire)
    }
}

// The allocation callback runs on the owner thread before CreateAsync resolves.
// A new document always gets a new lease URL, even on a retry of the same tab.
enum Document {
    Opening(Instant),
    Allocated { id: String, vm: u64, until: Instant },
    Bootstrapping { id: String, vm: u64, until: Instant },
    Mounting { id: String, vm: u64, until: Instant },
    Ready { id: String, vm: u64 },
    Failed(String),
}

struct Worker {
    id: u64,
    active: Arc<AtomicBool>,
    finish_on_leave: bool,
}

// Survives tab changes. Only the owner thread reserves slots. A cancelled
// blocking operation releases its slot on worker exit, including after disposal.
pub(super) static WORKERS: opencode_kernel::Slot<Arc<AtomicUsize>> = opencode_kernel::Slot::new();

struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

pub(super) struct Mount {
    pub lease: Arc<Lease>,
    document: Document,
    upload: Option<(u64, String)>,
    calls: Vec<Worker>,
    serial: u64,
    pub(super) departure: Departure,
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
                url: format!("{}/index.html#{nonce:032x}", assets::origin(agent)?),
                active: AtomicBool::new(true),
            }),
            document: Document::Opening(Instant::now() + Duration::from_secs(15)),
            departure: Departure::None,
            serial: 0,
            upload: None,
            calls: Vec::new(),
        })
    }

    pub fn deadline(&self) -> Option<Instant> {
        match self.document {
            Document::Opening(until)
            | Document::Allocated { until, .. }
            | Document::Bootstrapping { until, .. }
            | Document::Mounting { until, .. } => Some(until),
            _ => None,
        }
    }

    pub fn ready(&self) -> bool {
        matches!(self.document, Document::Ready { .. })
    }

    pub fn embed(&self) -> Option<&str> {
        match &self.document {
            Document::Opening(_) => None,
            Document::Allocated { id, .. }
            | Document::Bootstrapping { id, .. }
            | Document::Mounting { id, .. }
            | Document::Ready { id, .. }
            | Document::Failed(id) => Some(id),
        }
    }

    pub fn cancel_reads(&self) {
        for call in &self.calls {
            if !call.finish_on_leave {
                call.active.store(false, Ordering::Release);
            }
        }
    }

    pub fn attached(&self, s: &App) -> bool {
        // A partial upload may be parked waiting for its next byte acknowledgement.
        // Drop it on a changed binding even before the account monitor wakes us.
        if !self.lease.active.load(Ordering::Acquire)
            || self.upload.is_some() && !self.lease.live()
            || self.deadline().is_some_and(|t| Instant::now() >= t)
        {
            return false;
        }
        match &self.document {
            Document::Opening(_) => true,
            Document::Failed(_) => false,
            Document::Allocated { id, vm, .. } => entry(s, id, *vm, &self.lease, true),
            Document::Ready { id, vm }
            | Document::Bootstrapping { id, vm, .. }
            | Document::Mounting { id, vm, .. } => entry(s, id, *vm, &self.lease, false),
        }
    }
}

pub(crate) fn allocated(s: &mut App, url: &str, id: &str, vm: Option<u64>) -> bool {
    if !super::document(s, url) {
        return false;
    }
    let Window::Active(m) = s.kernel.slots.get_mut(&WINDOW) else {
        return false;
    };
    let (Document::Opening(until), Some(vm)) = (&m.document, vm) else {
        return false;
    };
    if Instant::now() >= *until {
        return false;
    }
    m.document = Document::Allocated {
        id: id.into(),
        vm,
        until: *until,
    };
    true
}

pub(super) fn deleted(s: &mut App, tx: &mut rune::Tx, agent: &str, session: &str) -> bool {
    let Window::Active(m) = s.kernel.slots.untracked(&WINDOW) else {
        return false;
    };
    let Document::Ready { id, vm } = &m.document else {
        return false;
    };
    if m.lease.agent != agent || !valid(s, id, *vm, &m.lease) || !m.lease.live() {
        return false;
    }
    post(
        s,
        tx,
        id.clone(),
        json!({"kind":"deleted","session":session}),
    );
    true
}

fn valid(s: &App, id: &str, vm: u64, lease: &Lease) -> bool {
    let Window::Active(m) = s.kernel.slots.untracked(&WINDOW) else {
        return false;
    };
    (m.departure.pending()
        || (destination(s) == Some(lease.agent) && super::direct(s) == lease.session.as_deref()))
        && entry(s, id, vm, lease, false)
}

fn entry(s: &App, id: &str, vm: u64, lease: &Lease, loading: bool) -> bool {
    s.window.id == lease.window
        && rune::Tracked::untracked(&s.plugins).is_builtin_plugin(PLUGIN)
        && s.kernel
            .slots
            .untracked(&EMBEDS)
            .get_owned(PLUGIN, id)
            .is_some_and(|entry| {
                entry.vm_id == Some(vm)
                    && match entry.phase.status() {
                        "ready" => entry.phase.url() == lease.url,
                        // CEF reports its initial blank page while navigating. Keep the
                        // allocation alive, but only the ready lease URL can exchange frames.
                        "loading" if loading => {
                            entry.phase.url() == lease.url || entry.phase.url() == "about:blank"
                        }
                        _ => false,
                    }
            })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "camelCase")]
enum Frame {
    Attached,
    Started,
    Failed,
    Flushed {
        attempt: u64,
        saved: bool,
    },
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
    let budget = s.kernel.slots.untracked(&WORKERS).clone();
    let Window::Active(m) = s.kernel.slots.get_mut(&WINDOW) else {
        return;
    };
    if m.embed() != Some(&embed) || m.deadline().is_some_and(|until| Instant::now() >= until) {
        return;
    }
    match frame {
        Frame::Attached => {
            if let Document::Bootstrapping { until, .. } = m.document {
                m.document = Document::Mounting {
                    id: embed,
                    vm,
                    until,
                };
            }
            return;
        }
        Frame::Started if matches!(m.document, Document::Mounting { .. }) => {
            m.document = Document::Ready { id: embed, vm };
            return;
        }
        Frame::Failed => {
            m.document = Document::Failed(embed);
            m.lease.active.store(false, Ordering::Release);
            return;
        }
        Frame::Flushed { attempt, saved } => {
            m.departure.reply(attempt, saved);
            return;
        }
        Frame::Cancel { id } => {
            if let Some(call) = m.calls.iter().find(|call| call.id == id) {
                call.active.store(false, Ordering::Release);
            }
            if m.upload.as_ref().is_some_and(|(call, _)| *call == id) {
                m.upload = None;
            }
            return;
        }
        _ => (),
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
    let busy = |lease: Arc<Lease>, key: String, retryable: bool| {
        deliver(Box::new(move |s, tx| {
            if lease.live() && valid(s, &key, vm, &lease) {
                let text = r#"{"message":"Sigma is busy. Try again shortly."}"#;
                post(
                    s,
                    tx,
                    key,
                    json!({"id":id,"status":429,"text":text,"last":true,"event":false,"busy":retryable}),
                );
            }
        }));
    };
    // Only first frames advance the serial. A continuation belongs exclusively
    // to the one parked upload, even when Stop has since used a newer serial.
    if offset == 0 {
        if id <= m.serial || id >= (1 << 53) {
            return;
        }
        m.serial = id;
        if !last {
            if m.upload.is_some() {
                return busy(m.lease.clone(), embed, false);
            }
            m.upload = Some((id, String::new()));
        }
    }
    let data = if offset == 0 && last {
        text
    } else {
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
                    && m.upload.as_ref().is_some_and(|(key, _)| *key == id)
                {
                    post(s, tx, embed, json!({"id": id, "ack": bytes}));
                }
            }));
            return;
        }
        let Some((_, data)) = m.upload.take() else {
            return;
        };
        data
    };
    let Ok(request) = serde_json::from_str::<operations::Call>(&data) else {
        return;
    };
    if m.upload.is_some() && !request.stop() {
        return busy(m.lease.clone(), embed, false);
    }
    let bootstrap = match &m.document {
        Document::Allocated { until, .. } if request.bootstrap() => Some(*until),
        Document::Mounting { .. } | Document::Ready { .. } if !request.bootstrap() => None,
        _ => return,
    };
    let lease = m.lease.clone();
    if m.departure.pending() && !request.save() {
        return busy(lease, embed, false);
    }
    if budget.load(Ordering::Acquire) >= request.capacity() {
        return busy(lease, embed, true);
    }
    if let Some(until) = bootstrap {
        m.document = Document::Bootstrapping {
            id: embed.clone(),
            vm,
            until,
        };
    }
    budget.fetch_add(1, Ordering::AcqRel);
    let permit = Permit(budget);
    let active = Arc::new(AtomicBool::new(true));
    m.calls.push(Worker {
        id,
        active: active.clone(),
        finish_on_leave: request.finish_on_leave(),
    });
    std::thread::spawn(move || {
        let _permit = permit;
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
                m.calls.retain(|call| call.id != id);
            }
        }));
    });
}

pub(super) fn post(s: &mut App, tx: &mut rune::Tx, id: String, frame: serde_json::Value) {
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

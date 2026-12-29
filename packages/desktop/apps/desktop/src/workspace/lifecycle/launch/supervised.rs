//! A supervisor owns the authenticated transport. Its anonymous stdin pipe
//! carries a private proposal and permission. Losing it retires every window,
//! worker and in-flight callback together, without a save or reconnect pass.
use opencode_kit::client::access;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::OnceLock;
use std::time::Duration;

static ORIGIN: OnceLock<String> = OnceLock::new();
static ACCOUNT_LABEL: OnceLock<String> = OnceLock::new();

fn lock() -> ! {
    std::process::exit(78)
}

pub(crate) fn account_label() -> Option<&'static str> {
    ACCOUNT_LABEL.get().map(String::as_str)
}

pub(crate) fn active() -> bool {
    ORIGIN.get().is_some()
}

// Reserve the actual outbox identities before the review GET. A directory alone
// cannot distinguish two drafts in different windows, or a replay of either.
type Submission = (String, String);
#[derive(Default)]
enum Reservation {
    #[default]
    Idle,
    Draft(Submission),
    EmptySession(Submission),
}

static REVIEW: opencode_kernel::Slot<Reservation> = opencode_kernel::Slot::new_untracked_mut();

pub(crate) fn review(app: &mut crate::App, tx: &mut rune::Tx) -> Result<Option<Submission>, ()> {
    if !active() {
        return Ok(None);
    }
    let submission = match &*app.route {
        crate::Route::Draft(_) => reserve(app, None),
        crate::Route::Session { id, .. } => {
            let sent = app.unsent.latest_for_session(id).and_then(|key| app.unsent.get(key));
            // Accepted entries stay in the local history even after cancellation.
            if let Some(sent) = sent.filter(|sent| sent.phase != crate::send_failed::Phase::Accepted) {
                if !sent.creates() || !matches!(sent.phase, crate::send_failed::Phase::Failed { .. }) {
                    return Ok(None);
                }
                (id.clone(), sent.id.clone())
            } else {
                // Removing an admitted first prompt can leave its session empty, even after restart.
                if app.transcripts.get(id).is_some_and(|t| t.has_user_message()) {
                    return Ok(None);
                }
                reserve(app, Some(id.clone()))
            }
        }
        _ => return Ok(None),
    };
    confirm(app, submission, tx).map(Some)
}

fn reserve(app: &mut crate::App, session: Option<String>) -> Submission {
    let slot = app.kernel.slots.get_or_default_mut_untracked(&REVIEW);
    let next = match (&*slot, session) {
        (Reservation::Draft(pair), None) => return pair.clone(),
        (Reservation::EmptySession(pair), Some(id)) if pair.0 == id => return pair.clone(),
        (_, Some(id)) => Reservation::EmptySession((id, opencode_kit::client::message_id())),
        (_, None) => Reservation::Draft((opencode_kit::client::session_id(), opencode_kit::client::message_id())),
    };
    *slot = next;
    match slot {
        Reservation::Draft(pair) | Reservation::EmptySession(pair) => pair.clone(),
        Reservation::Idle => unreachable!(),
    }
}

pub(crate) fn allow_retry(app: &mut crate::App, id: &str, tx: &mut rune::Tx) -> bool {
    if !active() { return true; }
    let Some(sent) = app.unsent.get(id) else { return false };
    if !sent.creates() { return true; }
    confirm(app, (sent.session.clone(), sent.id.clone()), tx).is_ok()
}

fn confirm(app: &mut crate::App, submission: Submission, tx: &mut rune::Tx) -> Result<Submission, ()> {
    let (session, message) = &submission;
    let input = serde_json::json!({
        "directory": app.composer_directory(), "session": session, "message": message,
    });
    let result = crate::plugin_host::run_slash(app, "sigma-plm.can-start", &input.to_string(), tx);
    if result == crate::plugin_host::SlashRun::NotHandled {
        crate::status_toast::say(app, opencode_i18n::t!("settings.extensions.plugins.loadFailed"), "Sigma PLM");
    }
    if result != crate::plugin_host::SlashRun::Ran {
        return Err(());
    }
    *app.kernel.slots.get_or_default_mut_untracked(&REVIEW) = Reservation::Idle;
    Ok(submission)
}

fn permit(origin: &str, _: &str, _: &str, phase: access::Phase<'_>) -> bool {
    // The relay forwards a 403 only after rechecking the original grant.
    if let access::Phase::Response { status: 401, .. } = phase {
        lock();
    }
    ORIGIN.get().is_some_and(|base| base == origin.trim_end_matches('/'))
}

pub(crate) fn enter() {
    if std::env::var_os("OPENCODE_SUPERVISED").is_none() {
        return;
    }
    let Some(origin) = std::env::args().skip_while(|v| v != "--server").nth(1) else { lock() };
    if !origin.starts_with("http://127.0.0.1:")
        || !std::env::args().any(|v| v == "--no-local-server")
        || std::env::var_os("RUNE_DIRS_ROOT").is_none()
        || ORIGIN.set(origin).is_err()
        || !access::install(permit)
    {
        lock();
    }
    // A v2 child would treat the proposal itself as permission.
    if std::env::var("OPENCODE_SUPERVISED").as_deref() != Ok("3") {
        lock();
    }
    let Some(allowance) = std::env::var("OPENCODE_STARTUP_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|ms| (1..=24_000).contains(ms))
    else {
        lock();
    };
    // One frozen-parent fallback covers both reads. Only the supervisor
    // knows the grant clock, including time spent loading this image.
    let (permit, start) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut pipe = BufReader::new(std::io::stdin().lock());
        let mut gate = Gate::Label;
        signal(b"ready-v3\n");
        loop {
            let limit = match gate {
                Gate::Label => 4096,
                Gate::Prepared(_) => b"open-v3".len(),
                Gate::Open(label) => {
                    if permit.send(label).is_err() {
                        lock();
                    }
                    // An explicit stop, any other input or EOF retires the host.
                    let _ = pipe.fill_buf();
                    lock();
                }
            };
            let mut bytes = Vec::new();
            let mut frame = pipe.by_ref().take((limit + 2) as u64);
            if frame.read_until(b'\n', &mut bytes).is_err() || !pipe.buffer().is_empty() {
                // Both messages require a reply first. Buffered suffixes are out of order.
                lock();
            }
            let Some(line) = bytes.strip_suffix(b"\n") else { lock() };
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            if line.len() > limit {
                lock();
            }
            gate = gate.step(line).unwrap_or_else(|| lock());
            if matches!(gate, Gate::Prepared(_)) {
                signal(b"prepared-v3\n");
            }
        }
    });
    let Ok(label) = start.recv_timeout(Duration::from_millis(allowance)) else { lock() };
    signal(b"attached-v3\n");
    if ACCOUNT_LABEL.set(label).is_err() {
        lock();
    }
}

enum Gate {
    Label,
    Prepared(String),
    Open(String),
}

impl Gate {
    fn step(self, line: &[u8]) -> Option<Self> {
        match self {
            Self::Label => {
                let label = serde_json::from_slice::<String>(line).ok()?;
                if label.trim().is_empty() || label.chars().any(char::is_control) {
                    return None;
                }
                Some(Self::Prepared(label))
            }
            Self::Prepared(label) if line == b"open-v3" => Some(Self::Open(label)),
            _ => None,
        }
    }
}

fn signal(record: &[u8]) {
    let mut out = std::io::stdout().lock();
    if out.write_all(record).and_then(|()| out.flush()).is_err() {
        lock();
    }
}

//! Managed startup owns one native link across all windows. The launch
//! pipes have no authority after the owner consumes permission.
mod binding;
mod lifetime;
mod presence;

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

fn permit(origin: &str, _: &str, path: &str, phase: access::Phase<'_>) -> bool {
    if !ORIGIN.get().is_some_and(|base| base == origin.trim_end_matches('/')) {
        return false;
    }
    match phase {
        access::Phase::Response { status: 401, .. } => lock(),
        access::Phase::Response { status: 403, .. } => presence::check(true),
        access::Phase::Request if path != "/api/event" => presence::check(false),
        _ => presence::epoch().is_some(),
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    version: u8,
    label: String,
    binding: binding::Binding,
}

pub(crate) fn enter() {
    if std::env::var_os("OPENCODE_SUPERVISED").is_none() {
        return;
    }
    let Some(origin) = std::env::args().skip_while(|v| v != "--server").nth(1) else { lock() };
    if std::env::var("OPENCODE_SUPERVISED").as_deref() != Ok("4")
        || origin.strip_prefix("http://127.0.0.1:").and_then(|p| p.parse::<u16>().ok()).is_none()
        || !std::env::args().any(|v| v == "--no-local-server")
        || std::env::var_os("RUNE_DIRS_ROOT").is_none()
        || ORIGIN.set(origin).is_err() || !access::install(permit)
    {
        lock();
    }
    let Some(allowance) = std::env::var("OPENCODE_STARTUP_MS").ok()
        .and_then(|s| s.parse::<u64>().ok()).filter(|ms| (1..=24_000).contains(ms))
    else { lock() };
    let (done, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut pipe = BufReader::new(std::io::stdin().lock());
        signal(format!("ready-v4 {}\n", std::process::id()).as_bytes());
        let proposal: Proposal = serde_json::from_slice(&frame(&mut pipe, 16384)).unwrap_or_else(|_| lock());
        if proposal.version != 4 || proposal.label.trim().is_empty() || proposal.label.len() > 4096 ||
            proposal.label.chars().any(char::is_control) { lock() }
        binding::install(proposal.binding).unwrap_or_else(|_| lock());
        let prepared = presence::open().unwrap_or_else(|_| lock());
        signal(b"prepared-v4\n");
        let line = frame(&mut pipe, 72);
        let Some(key) = line.strip_prefix(b"open-v4 ").and_then(|v| std::str::from_utf8(v).ok()) else { lock() };
        // The launcher closes its write half. A duplicate in a later packet
        // must not be mistaken for an independent permission.
        if !matches!(pipe.fill_buf(), Ok([])) { lock() }
        drop(pipe);
        presence::activate(prepared, key).unwrap_or_else(|_| lock());
        if done.send(proposal.label).is_err() { lock() }
    });
    let Ok(label) = rx.recv_timeout(Duration::from_millis(allowance)) else { lock() };
    if ACCOUNT_LABEL.set(label).is_err() { lock() }
    // The owner has committed. Even a dead launcher must not lock this host.
    let _ = std::io::stdout().lock().write_all(b"attached-v4\n");
    lifetime::close_pipes();
}

fn frame(pipe: &mut BufReader<std::io::StdinLock<'_>>, limit: usize) -> Vec<u8> {
    let mut bytes = Vec::new();
    if pipe.by_ref().take((limit + 1) as u64).read_until(b'\n', &mut bytes).is_err()
        || bytes.pop() != Some(b'\n') || !pipe.buffer().is_empty() { lock() }
    bytes
}

fn signal(record: &[u8]) {
    let mut out = std::io::stdout().lock();
    if out.write_all(record).and_then(|()| out.flush()).is_err() { lock() }
}

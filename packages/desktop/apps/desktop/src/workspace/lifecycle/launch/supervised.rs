//! A supervisor owns the authenticated transport. Its anonymous stdin pipe
//! carries the account label followed by display deadlines. Losing it retires every window,
//! worker and in-flight callback together, without a save or reconnect pass.
use opencode_kit::client::access;
use std::io::BufRead;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static ORIGIN: OnceLock<String> = OnceLock::new();
static ACCOUNT_LABEL: OnceLock<String> = OnceLock::new();
static UNTIL: AtomicU64 = AtomicU64::new(0);

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(u64::MAX, |d| d.as_millis() as u64)
}

fn lock() -> ! {
    std::process::exit(78)
}

pub(crate) fn check() {
    if active() && now() >= UNTIL.load(Ordering::Acquire) {
        lock();
    }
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
    check();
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
    check();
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
    check();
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
    // Cold OS image validation can outlast a display lease. Ask for the
    // first fresh deadline only once the host is ready to consume it.
    println!("ready");
    let (ready, start) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut lines = std::io::stdin().lock().lines();
        let Some(Ok(label)) = lines.next() else { lock() };
        let Ok(label) = serde_json::from_str::<String>(&label) else { lock() };
        if ACCOUNT_LABEL.set(label).is_err() {
            lock();
        }
        for line in lines {
            let Some(end) = line.ok().and_then(|value| value.parse::<u64>().ok()) else { lock() };
            let time = now();
            if end <= time || end - time > 2000 {
                lock();
            }
            match UNTIL.swap(end, Ordering::AcqRel) {
                0 => { let _ = ready.send(()); }
                previous if previous <= time => lock(),
                _ => {}
            }
        }
        lock();
    });
    if start.recv_timeout(Duration::from_secs(2)).is_err() {
        lock();
    }
    std::thread::spawn(|| loop {
        check();
        std::thread::sleep(Duration::from_millis(25));
    });
}

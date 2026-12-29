//! A supervisor owns the authenticated transport. Its anonymous stdin pipe
//! carries one verified account label. Losing it retires every window,
//! worker and in-flight callback together, without a save or reconnect pass.
use opencode_kit::client::access;
use std::io::BufRead;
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
    // Refuse deadline-based launchers before opening the profile.
    if std::env::var("OPENCODE_SUPERVISED").as_deref() != Ok("2") {
        lock();
    }
    // The supervisor owns the deadline from grant request through label
    // delivery. This spawn-time remainder only guards a frozen supervisor.
    let Some(allowance) = std::env::var("OPENCODE_STARTUP_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|ms| (1..=24_000).contains(ms))
    else {
        lock();
    };
    println!("ready-v2");
    let (ready, start) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut pipe = std::io::stdin().lock();
        let mut line = String::new();
        if pipe.read_line(&mut line).is_err() || !line.ends_with('\n') {
            lock();
        }
        let Ok(label) = serde_json::from_str::<String>(&line) else { lock() };
        if label.is_empty() || ACCOUNT_LABEL.set(label).is_err() || ready.send(()).is_err() {
            lock();
        }
        // EOF, an explicit stop or any unexpected input terminates the whole host.
        let _ = pipe.fill_buf();
        lock();
    });
    if start.recv_timeout(Duration::from_millis(allowance)).is_err() {
        lock();
    }
    println!("attached-v2");
}

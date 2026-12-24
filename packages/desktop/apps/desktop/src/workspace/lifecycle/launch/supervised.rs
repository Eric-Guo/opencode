//! A supervisor owns the authenticated transport. Its anonymous stdin pipe
//! carries only absolute display deadlines. Losing it retires every window,
//! worker and in-flight callback together, without a save or reconnect pass.
use opencode_kit::client::access;
use std::io::BufRead;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static ORIGIN: OnceLock<String> = OnceLock::new();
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

pub(crate) fn active() -> bool {
    ORIGIN.get().is_some()
}

// Reserve the actual outbox identities before the review GET. A directory alone
// cannot distinguish two drafts in different windows, or a replay of either.
type Submission = (String, String);
static REVIEW: opencode_kernel::Slot<Option<Submission>> = opencode_kernel::Slot::new_untracked_mut();

pub(crate) fn review(app: &mut crate::App, tx: &mut rune::Tx) -> Result<Option<Submission>, ()> {
    if !active() {
        return Ok(None);
    }
    check();
    let (session, message) = match &*app.route {
        crate::Route::Draft(_) => app.kernel.slots.get_or_default_mut_untracked(&REVIEW)
            .get_or_insert_with(|| (opencode_kit::client::session_id(), opencode_kit::client::message_id()))
            .clone(),
        crate::Route::Session { id, .. } => {
            // A create may have succeeded before the first admission was refused.
            let Some(sent) = app.unsent.latest_for_session(id).and_then(|key| app.unsent.get(key)) else {
                return Ok(None);
            };
            if !sent.creates() || !matches!(sent.phase, crate::send_failed::Phase::Failed { .. }) {
                return Ok(None);
            }
            (id.clone(), sent.id.clone())
        }
        _ => return Ok(None),
    };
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
    if matches!(*app.route, crate::Route::Draft(_)) {
        app.kernel.slots.get_or_default_mut_untracked(&REVIEW).take();
    }
    Ok(Some((session, message)))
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
        for line in std::io::stdin().lock().lines() {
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

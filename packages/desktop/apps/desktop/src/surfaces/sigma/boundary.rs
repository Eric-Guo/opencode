//! A running app never changes authority. An issuer can renew only by restarting.
//! The durable owner exists before serving, so a failed logout write cannot unlock another user.
use super::account::{self, Grant};
use crate::servers::sidecar::sigma;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::{
    OnceLock,
    atomic::{AtomicU8, Ordering},
};
use std::time::{Duration, Instant};

#[repr(u8)]
#[derive(Clone, Copy, PartialEq)]
enum State {
    Live,
    Ending,
    Withdrawn,
    Revoked,
    Cancelled,
}
static STATE: AtomicU8 = AtomicU8::new(State::Live as u8);
type Window = rune::AppHandle<crate::App>;
static WINDOWS: std::sync::Mutex<Vec<Window>> = std::sync::Mutex::new(Vec::new());

fn pin(path: &Path, value: &str) -> Option<()> {
    match OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
    {
        Ok(mut f) => {
            f.write_all(value.as_bytes()).ok()?;
            f.sync_all().ok()?;
            File::open(path.parent()?).ok()?.sync_all().ok()?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return None,
    }
    (fs::canonicalize(path).ok()? == path && fs::read_to_string(path).ok()? == value).then_some(())
}

enum Gate {
    Admission,
    Renewal,
    End(Instant),
}

pub(crate) fn exclusive(g: &Grant) -> Option<File> {
    acquire(g, Gate::Admission)
}

pub(crate) fn renewal_lock(g: &Grant) -> Option<File> {
    acquire(g, Gate::Renewal)
}

fn acquire(g: &Grant, gate: Gate) -> Option<File> {
    let root = g.scope.parent()?;
    if g.scope.canonicalize().ok()? != g.scope || !g.current() {
        return None;
    }
    let stamp = g.binding()?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(root.join("issuer.lock"))
        .ok()?;
    // A concurrent launcher or renewal may release the lock momentarily.
    // Retry only contention and charge it to the original watchdog deadline.
    if matches!(gate, Gate::Admission) {
        lock.lock().ok()?;
    } else {
        loop {
            match lock.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) => match gate {
                    Gate::Renewal if live() => (),
                    Gate::End(deadline) if Instant::now() < deadline && g.current() => (),
                    _ => return None,
                },
                Err(_) => return None,
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }
    if !g.current() {
        return None;
    }
    let path = root.join("service.binding");
    if path.try_exists().ok()? && fs::read_to_string(&path).ok()? != stamp {
        return None;
    }
    let retired = g.scope.join("retired");
    if retired.try_exists().ok()? && fs::read_to_string(retired).ok()? == stamp {
        // Finish an interrupted release only when the old pin still exists.
        if !matches!(gate, Gate::Admission) || !path.try_exists().ok()? {
            return None;
        }
    }
    Some(lock)
}

pub(super) fn claim(g: &Grant) -> Option<()> {
    let root = g.scope.parent()?;
    let stamp = g.binding()?;
    // A port change must leave the old queue untouched. A new endpoint cannot adopt it.
    pin(
        &g.scope.join("endpoint"),
        &format!("{}\n{}", g.subject, g.origin),
    )?;
    pin(&root.join("service.binding"), &stamp)?;
    g.current().then_some(())
}

pub(super) fn release(g: &Grant) -> Option<()> {
    let root = g.scope.parent()?;
    let path = root.join("service.binding");
    if !g.current() || fs::read_to_string(&path).ok()? != g.binding()? {
        return None;
    }
    let retired = g.scope.join("retired");
    let tmp = g.scope.join(format!(".retired-{}", std::process::id()));
    pin(&tmp, &g.binding()?)?;
    fs::rename(tmp, retired).ok()?;
    File::open(&g.scope).ok()?.sync_all().ok()?;
    let marker = g.transition()?;
    if marker.try_exists().ok()? {
        if fs::read_to_string(&marker).ok()? != g.binding()? {
            return None;
        }
        fs::remove_file(marker).ok()?;
    }
    fs::remove_file(path).ok()?;
    File::open(root).ok()?.sync_all().ok()
}

pub(crate) fn matches(g: &Grant) -> bool {
    let Some(root) = g.scope.parent() else {
        return false;
    };
    let Some(id) = g.binding() else { return false };
    fs::read_to_string(root.join("service.binding")).is_ok_and(|stamp| stamp == id)
        && fs::read_to_string(g.scope.join("endpoint"))
            .is_ok_and(|stamp| stamp == format!("{}\n{}", g.subject, g.origin))
}

pub(crate) fn permitted() -> bool {
    STATE.load(Ordering::Acquire) == State::Live as u8 && account::fresh()
}
pub(crate) fn live() -> bool {
    permitted() && account::current().is_some_and(matches) && sigma::bound()
}

// Mirror the UI thread's live handles at registration and removal. A closed
// first window must not prevent redaction in the other windows.
pub(crate) fn windows(open: &[(String, Window)]) {
    *WINDOWS.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = open.iter().map(|(_, h)| h.clone()).collect();
}

pub(super) fn deleted(agent: &'static str, id: &str) {
    let handles = WINDOWS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    for handle in handles {
        let session = id.to_owned();
        handle.update_if(move |s, tx| super::bridge::deleted(s, tx, agent, &session));
        handle.wake();
    }
}

fn dispatch(
    origin: &str,
    method: &str,
    path: &str,
    phase: opencode_kit::client::access::Phase<'_>,
) -> bool {
    if !live() || sigma::origin() != Some(origin) {
        return false;
    }
    super::routes::allows_request(method, path, phase) && live()
}

pub(super) fn install() -> bool {
    opencode_kit::client::access::install(dispatch)
}

fn move_from_live(to: State) -> bool {
    STATE
        .compare_exchange(
            State::Live as u8,
            to as u8,
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_ok()
}

// Withdraw access synchronously. Keychain I/O may block independently of the monitor.
pub(crate) fn withdraw() {
    if move_from_live(State::Withdrawn) {
        let handles = WINDOWS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        for handle in handles {
            handle.update_if(|_, tx| {
                tx.instant();
                true
            });
            handle.wake();
        }
        // A Keep-running decision may already have returned to its quit
        // hook. Do not depend on the monitor running again in that case.
        if sigma::ending() {
            stop_withdrawn();
        }
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(2));
            revoke();
        });
    }
}

// A window quit may race the monitor. Wait for the same verified retirement
// before either path exits, leaving externally owned services alone.
fn stop_withdrawn() {
    static STOP: OnceLock<()> = OnceLock::new();
    STOP.get_or_init(|| {
        if sigma::managed() {
            let _ = sigma::quit(sigma::Exit::End);
        }
    });
}

pub(super) fn revoke() {
    withdraw();
    if STATE.compare_exchange(
        State::Withdrawn as u8,
        State::Revoked as u8,
        Ordering::AcqRel,
        Ordering::Acquire,
    ).is_ok() {
        stop_withdrawn();
        let first = WINDOWS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).first().cloned();
        if let Some(h) = first {
            h.quit();
        }
        // A revoked startup without a window cannot run window hooks.
        std::thread::sleep(std::time::Duration::from_secs(3));
        std::process::exit(43);
    }
}

// Reserve the issuer gate at the click, before window flushing or service shutdown.
static END_LOCK: OnceLock<File> = OnceLock::new();
pub(super) fn ending_locked(g: &Grant) -> bool {
    if END_LOCK.get().is_some() {
        return true;
    }
    // The UI only tried once. Join a renewal from the shutdown hook.
    acquire(g, Gate::End(Instant::now() + account::DEADLINE))
        .is_some_and(|lock| END_LOCK.set(lock).is_ok())
}
pub(super) fn request_end(tx: &mut rune::Tx) {
    if move_from_live(State::Ending) {
        if let Some(g) = account::current()
            && g.mark_end().is_some()
            && let Some(lock) = acquire(g, Gate::End(Instant::now()))
        {
            END_LOCK.get_or_init(|| lock);
        }
        tx.quit();
    }
}
pub(super) fn cancel(tx: &mut rune::Tx) {
    if move_from_live(State::Cancelled) {
        tx.quit();
    }
}

pub(crate) fn before_service_quit() {
    match STATE.load(Ordering::Acquire) {
        a if a == State::Ending as u8 => account::end(),
        a if a == State::Withdrawn as u8 || a == State::Revoked as u8 => {
            stop_withdrawn();
            crate::storage::flush(opencode_storage::FlushReason::SessionEnd, true);
            std::process::exit(43)
        }
        a if a == State::Cancelled as u8 => {
            crate::storage::flush(opencode_storage::FlushReason::SessionEnd, true);
            std::process::exit(41)
        }
        _ => (),
    }
}

//! Apple Silicon dev foundation. Only a verified election gives stop authority.
//! The rest of the app uses the ordinary explicit URL transport and existing SSE hub.
pub(crate) mod identity;
mod mac;
pub(crate) mod proxy;
mod recovery;
mod stage;
use super::{probe, process, pty_handoff};
use crate::surfaces::sigma::account::{self, Grant};
use rune_sha::Sha256;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{File, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::{
    fs,
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
    thread,
    time::{Duration, Instant},
};

type Check<T> = Result<T, &'static str>;
const ROOT: &str = "Locked · Check the isolated profile and registration paths.";
const PAIR: &str = "Locked · Restore the matching Apple Silicon CLI pair and retry.";
const ENV: &str = "Locked · Check the service configuration and saved environment.";
const OWNER: &str = "Locked · Verify the service owner and registration before retrying.";
const PORT: &str = "Locked · The requested loopback port is occupied. Choose a free port.";
const BIND: &str = "Locked · Sign in again with the matching profile.";
const TIME: &str = "Locked · Service startup timed out. Check the owner and retry.";
const CAPS: &str = "7777 unavailable · Check the configured agent, skill and tool, then relaunch.";
const FILE: &str = "service-eric_dev.json";
const DB: &str = "opencode-eric_dev.db";
const WAIT: Duration = Duration::from_millis(75);
static ACTIVE: OnceLock<Bound> = OnceLock::new();
static QUIT: RwLock<Quit> = RwLock::new(Quit::Running);
#[derive(Serialize, Deserialize, PartialEq)]
struct Stamp {
    origin: String,
    image: String,
    scope: PathBuf,
    pid: u32,
    created: u64,
    registration: String,
    generation: String,
    subject: String,
}
struct Bound {
    file: PathBuf,
    root: PathBuf,
    origin: String,
    stamp: Stamp,
    owned: bool,
}
#[derive(Clone, Copy)]
enum Policy {
    Clear,
    Handoff,
}
pub(crate) fn origin() -> Option<&'static str> {
    ACTIVE.get().map(|b| b.origin.as_str())
}

fn regular(path: &Path) -> Check<()> {
    if !path.is_file() || fs::canonicalize(path).as_deref().ok() != Some(path) {
        return Err(PAIR);
    }
    Ok(())
}
fn directory(path: &Path) -> Check<()> {
    if !path.is_dir() || fs::canonicalize(path).as_deref().ok() != Some(path) {
        return Err(ROOT);
    }
    Ok(())
}
fn create_private(path: &Path) -> Check<()> {
    if !path.try_exists().map_err(|_| ROOT)? {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|_| ROOT)?;
    }
    directory(path)
}
fn trace(root: &Path, label: &'static str) {
    let dest = root.join("service-events");
    if let Ok(mut file) = OpenOptions::new()
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .append(true)
        .create(true)
        .open(dest)
    {
        let _ = writeln!(file, "{label}");
    }
}
fn lock(root: &Path) -> Check<File> {
    let f = OpenOptions::new()
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("election.lock"))
        .map_err(|_| ROOT)?;
    let limit = Instant::now() + Duration::from_secs(25);
    loop {
        match f.try_lock() {
            Ok(()) => return Ok(f),
            Err(std::fs::TryLockError::WouldBlock) if Instant::now() < limit => thread::sleep(WAIT),
            _ => return Err(TIME),
        }
    }
}
fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn read(file: &Path) -> Check<(probe::Info, String)> {
    regular(file).map_err(|_| OWNER)?;
    let data = fs::read(file).map_err(|_| OWNER)?;
    let info: probe::Info = serde_json::from_slice(&data).map_err(|_| OWNER)?;
    if info.version.as_deref() != Some(stage::VERSION)
        || info.password.as_deref().is_none_or(str::is_empty)
    {
        return Err(OWNER);
    }
    Ok((info, digest(&data)))
}
fn same(file: &Path, stamp: &Stamp) -> bool {
    read(file).is_ok_and(|(i, hash)| i.pid == stamp.pid && hash == stamp.registration)
        && mac::born(stamp.pid) == Some(stamp.created)
}
pub(crate) fn ending() -> bool {
    !QUIT
        .try_read()
        .is_ok_and(|state| matches!(*state, Quit::Running | Quit::Handoff))
}
pub(crate) fn bound() -> bool {
    !ending() && ACTIVE.get().is_some_and(|b| same(&b.file, &b.stamp))
}
fn port(origin: &str) -> Check<u16> {
    let addr = origin
        .strip_prefix("http://")
        .and_then(|x| x.parse::<SocketAddr>().ok())
        .ok_or(PORT)?;
    if addr.ip() != std::net::Ipv4Addr::LOCALHOST
        || addr.port() == 0
        || origin != format!("http://{addr}")
    {
        return Err(PORT);
    }
    Ok(addr.port())
}
fn get(info: &probe::Info, path: &str) -> Check<Value> {
    get_with_timeout(info, path, Duration::from_secs(2))
}
fn get_with_timeout(info: &probe::Info, path: &str, timeout: Duration) -> Check<Value> {
    let http = net_trust::build_agent(
        net_trust::agent_config_for(&info.url)
            .proxy(None)
            .timeout_global(Some(timeout))
            .max_redirects(0)
            .build(),
    );
    let mut result = http
        .get(format!("{}{path}", info.url))
        .header(
            "Authorization",
            probe::auth_header(info.password.as_deref()).ok_or(OWNER)?,
        )
        .call()
        .map_err(|_| TIME)?;
    let bytes = net_trust::read_body_bytes_limited(result.body_mut(), 8 << 20).map_err(|_| TIME)?;
    serde_json::from_slice(&bytes).map_err(|_| TIME)
}
fn authenticated(info: &probe::Info) -> Check<()> {
    let mut agent = probe::ProbeAgent::new(Duration::from_secs(1));
    if !matches!(probe::probe_result(info,&mut agent),probe::ProbeOutcome::Service(service)
        if service.compatible && service.state==probe::ServiceState::Ready && service.version.as_deref()==Some(stage::VERSION))
    {
        return Err(OWNER);
    }
    let client = opencode_kit::client::Server::new(&info.url);
    if client.auth_header() != probe::auth_header(info.password.as_deref()).as_deref() {
        return Err(OWNER);
    }
    Ok(())
}
fn capabilities(
    g: &Grant,
    root: &Path,
    info: &probe::Info,
    stamp: &Stamp,
    file: &Path,
) -> Check<()> {
    if !identity::authorized("7777") {
        return Ok(());
    }
    let loc = root.join("work/7777");
    directory(&loc)?;
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("location[directory]", loc.to_str().ok_or(ROOT)?)
        .finish();
    let until = Instant::now() + Duration::from_secs(6);
    let mut seen = [false; 3];
    let mut delay = WAIT;
    loop {
        if !g.current() || !same(file, stamp) {
            return Err(BIND);
        }
        for (n, (path, id, label)) in [
            ("agent", "7777", "ready-agent"),
            (
                "skill",
                g.skill.as_deref().unwrap_or("step-one"),
                "ready-skill",
            ),
            (
                "experimental/debug/agent/7777/tool",
                g.tool.as_deref().unwrap_or("read"),
                "ready-tool",
            ),
        ]
        .iter()
        .enumerate()
        {
            if seen[n] {
                continue;
            }
            if Instant::now() >= until {
                return Err(CAPS);
            }
            let Ok(value) = get(info, &format!("/api/{path}?{query}")) else {
                continue;
            };
            let data = &value["data"];
            if data.get(*id).is_some()
                || data.as_array().is_some_and(|a| {
                    a.iter().any(|x| {
                        let (primary, fallback) = if n == 1 {
                            ("name", "id")
                        } else {
                            ("id", "name")
                        };
                        x.get(primary)
                            .or_else(|| x.get(fallback))
                            .is_some_and(|value| value == *id)
                    })
                })
            {
                seen[n] = true;
                trace(root, label);
            }
        }
        if seen == [true; 3] {
            return Ok(());
        }
        if delay == WAIT {
            trace(root, "discovering");
        }
        thread::sleep(delay);
        delay = (delay * 2).min(Duration::from_millis(500));
    }
}
fn lease(root: &Path) -> PathBuf {
    root.join("elected.json")
}
fn owns(root: &Path, stamp: &Stamp) -> bool {
    let path = lease(root);
    regular(&path).is_ok()
        && fs::read(path)
            .ok()
            .and_then(|s| serde_json::from_slice::<Stamp>(&s).ok())
            .as_ref()
            == Some(stamp)
}
// With no current registration the upstream PTY reader accepts any unexpired sidecar.
// Require the exact previously verified handoff, for this grant and this origin.
fn handoff_key(g: &Grant, file: &Path) -> Check<String> {
    let path = file.with_file_name(format!("{FILE}.pty-handoff"));
    regular(&path)?;
    let key = (
        &g.subject,
        &g.generation,
        &g.origin,
        digest(&fs::read(path).map_err(|_| OWNER)?),
    );
    Ok(digest(&serde_json::to_vec(&key).map_err(|_| OWNER)?))
}
fn pending(root: &Path) -> PathBuf {
    root.join("terminal.pending")
}
fn check_handoff(g: &Grant, root: &Path, file: &Path) -> Check<bool> {
    let ticket = file.with_file_name(format!("{FILE}.pty-handoff"));
    let marker = pending(root);
    if !ticket.try_exists().map_err(|_| OWNER)? && !marker.try_exists().map_err(|_| OWNER)? {
        return Ok(false);
    }
    regular(&marker)?;
    if fs::read_to_string(marker).map_err(|_| OWNER)? != handoff_key(g, file)? {
        return Err(BIND);
    }
    Ok(true)
}
fn spawn(g: &Grant, root: &Path, file: &Path, db: &Path, port: u16) -> Check<Stamp> {
    if lease(root).try_exists().map_err(|_| OWNER)? {
        return Err(OWNER);
    }
    if check_handoff(g, root, file)? && !pty_handoff::fresh(file) {
        trace(root, "expired-terminal");
        return Err("Locked · Terminal handoff expired. Verify the old terminal before recovery.");
    }
    mac::vacant(db, port)?;
    trace(root, "validating-pair");
    let env = stage::prepare(g, root, file)?;
    if !g.current() || file.try_exists().map_err(|_| OWNER)? {
        return Err(BIND);
    }
    mac::vacant(db, port)?;
    stage::configure(root, &env)?;
    trace(root, "configured-cold");
    let env = if check_handoff(g, root, file)? {
        let next = pty_handoff::environment(file, &env);
        if !pty_handoff::fresh(file) {
            return Err(OWNER);
        }
        next
    } else {
        env
    };
    if env.contains_key("OPENCODE_PTY_HANDOFF") {
        trace(root, "adopting-terminal");
    }
    if !g.current() || file.try_exists().map_err(|_| OWNER)? {
        return Err(OWNER);
    }
    mac::vacant(db, port)?;
    recovery::start(g, root, &env, port)
}
fn connect_inner(g: &Grant, root: &Path) -> Check<Bound> {
    let managed = std::env::args().any(|s| s == "--sigma-managed");
    let port = port(&g.origin)?;
    let file = root.join("state/opencode").join(FILE);
    let db = root.join("data/opencode").join(DB);
    if g.version != stage::VERSION
        || option_env!("OPENCODE_RUNE_SERVICE_FILE") != Some(FILE)
        || !g.current()
        || managed && (g.pid != 0 || !g.registration.is_empty())
    {
        return Err(BIND);
    }
    for d in ["state/opencode", "data", "config/opencode", "work"] {
        directory(&root.join(d))?;
    }
    if db.exists() {
        regular(&db)?;
    }
    if root.join("data/opencode").exists() {
        directory(&root.join("data/opencode"))?;
    }
    let _lock = if managed { Some(lock(root)?) } else { None };
    if !g.current() {
        return Err(BIND);
    }
    let launched = if managed {
        match recovery::resume(g, root, &file, &db)? {
            Some(launch) => Some(launch),
            None if fs::symlink_metadata(&file)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                Some(spawn(g, root, &file, &db, port)?)
            }
            None => None,
        }
    } else {
        None
    };
    if let Some(launch) = &launched {
        recovery::wait(g, &file, &db, launch)?;
    }
    let (info, registration) = read(&file)?;
    if info.url != g.origin
        || (!managed && (g.pid != info.pid || g.registration != registration))
        || launched.as_ref().is_some_and(|l| l.pid != info.pid)
    {
        return Err(OWNER);
    }
    let (created, node) = mac::inspect(&info, &db, port)?;
    mac::binary(&node, stage::NODE)?;
    let stamp = Stamp::new(g, info.pid, created, registration);
    let ours = node == stage::path(root).join("opencode-cli");
    if launched.is_some() && !ours {
        return Err(OWNER);
    }
    authenticated(&info)?;
    trace(root, "verified-http");
    // Cold location activation can outlast HTTP readiness under disk contention.
    // Keep the shorter deadline on every subsequent verification and retirement.
    let seconds = if launched.is_some() { 6 } else { 2 };
    let global = get_with_timeout(&info, "/global/config", Duration::from_secs(seconds))?;
    if global["clerk_code"] != g.subject
        || (!identity::fixture() && !ours)
        || ["7777", "cybros-bi"].iter().any(|agent| {
            let hidden = global["hide_agents"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == *agent));
            hidden == identity::authorized(agent)
        })
        || !g.current()
        || !same(&file, &stamp)
    {
        return Err(BIND);
    }
    trace(root, "verified-principal");
    if let Some(launch) = &launched {
        recovery::publish(g, root, &file, launch, &stamp)?;
        if check_handoff(g, root, &file)? {
            pty_handoff::complete(&file, &info);
            fs::remove_file(pending(root)).map_err(|_| OWNER)?;
        }
        trace(root, "elected");
    } else {
        trace(root, if managed { "reused" } else { "attached" });
    }
    let owned = managed && ours && owns(root, &stamp);
    if managed && !owned && (ours || lease(root).try_exists().map_err(|_| OWNER)?) {
        return Err(OWNER);
    }
    drop(_lock);
    capabilities(g, root, &info, &stamp, &file)?;
    if !g.current() || !same(&file, &stamp) {
        return Err(BIND);
    }
    if owned {
        let _guard = lock(root)?;
        if !g.current() || !owns(root, &stamp) || !same(&file, &stamp) {
            return Err(OWNER);
        }
        proxy::publish(root, &stamp)?;
    }
    trace(root, "ready");
    Ok(Bound {
        file,
        root: root.into(),
        origin: info.url,
        stamp,
        owned,
    })
}
pub(crate) fn connect(g: &Grant) -> Check<()> {
    let root = g.scope.join("e");
    directory(&root)?;
    match connect_inner(g, &root) {
        Ok(b) => ACTIVE.set(b).map_err(|_| OWNER),
        Err(e) => {
            trace(
                &root,
                if e == CAPS {
                    "missing-capability"
                } else {
                    "refused"
                },
            );
            Err(e)
        }
    }
}
fn stop(b: &Bound, policy: Policy, grant: &Grant) -> Check<()> {
    let _lock = lock(&b.root)?;
    let authorized = || {
        crate::surfaces::sigma::boundary::matches(grant)
            && match policy {
                Policy::Clear => grant.owns_profile(),
                Policy::Handoff => grant.current(),
            }
    };
    let file = &b.file;
    let (info, hash) = read(file)?;
    if hash != b.stamp.registration || !authorized() {
        return Err(OWNER);
    }
    let db = b.root.join("data/opencode").join(DB);
    let port = port(&b.origin)?;
    if matches!(policy, Policy::Handoff) {
        stage::prepare(grant, &b.root, file)?;
    }
    let verify = || -> Check<()> {
        if !authorized()
            || !owns(&b.root, &b.stamp)
            || !same(file, &b.stamp)
            || info.url != b.origin
        {
            return Err(OWNER);
        }
        let (start, node) = mac::inspect(&info, &db, port)?;
        if start != b.stamp.created || node != stage::path(&b.root).join("opencode-cli") {
            return Err(OWNER);
        }
        mac::binary(&node, stage::NODE)?;
        authenticated(&info)?;
        if get(&info, "/global/config")?["clerk_code"] != b.stamp.subject || !same(file, &b.stamp) {
            return Err(BIND);
        }
        Ok(())
    };
    verify()?;
    match policy {
        Policy::Clear => {
            if check_handoff(grant, &b.root, file)? {
                pty_handoff::clear(file);
                fs::remove_file(pending(&b.root)).map_err(|_| OWNER)?;
            }
        }
        Policy::Handoff => {
            let mut f = OpenOptions::new()
                .mode(0o600)
                .create_new(true)
                .write(true)
                .open(pending(&b.root))
                .map_err(|_| OWNER)?;
            if pty_handoff::prepare_checked(file, &info).is_none() {
                // The marker was exclusively created above. No ticket belongs to this attempt.
                let _ = fs::remove_file(pending(&b.root));
                return Err(OWNER);
            }
            f.write_all(handoff_key(grant, file)?.as_bytes())
                .map_err(|_| OWNER)?;
            f.sync_all().map_err(|_| OWNER)?;
        }
    }
    verify()?;
    if !authorized()
        || !owns(&b.root, &b.stamp)
        || !same(file, &b.stamp)
        || !process::terminate_graceful(info.pid)
    {
        return Err(OWNER);
    }
    let until = Instant::now() + Duration::from_secs(6);
    while process::is_alive(info.pid) {
        if mac::born(info.pid).is_some_and(|n| n != b.stamp.created) || Instant::now() >= until {
            return Err(OWNER);
        }
        thread::sleep(WAIT);
    }
    mac::vacant(&db, port)?;
    if file.try_exists().map_err(|_| OWNER)? {
        if !authorized()
            || read(file)?.1 != b.stamp.registration
            || !owns(&b.root, &b.stamp)
            || process::is_alive(info.pid)
        {
            return Err(OWNER);
        }
        fs::remove_file(file).map_err(|_| OWNER)?;
    }
    if !authorized()
        || !owns(&b.root, &b.stamp)
        || process::is_alive(info.pid)
        || file.try_exists().map_err(|_| OWNER)?
    {
        return Err(OWNER);
    }
    fs::remove_file(lease(&b.root)).map_err(|_| OWNER)?;
    mac::vacant(&db, port)?;
    if file.try_exists().map_err(|_| OWNER)?
        || lease(&b.root).try_exists().map_err(|_| OWNER)?
        || process::is_alive(info.pid)
        || !authorized()
    {
        return Err(OWNER);
    }
    trace(
        &b.root,
        if matches!(policy, Policy::Clear) {
            "stopped-clear"
        } else {
            "stopped-handoff"
        },
    );
    Ok(())
}
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Outcome {
    Stopped,
    Preserved,
    Refused,
}

pub(crate) enum Exit {
    Host { stop_service: bool },
    End,
}

// Keep-running closes the host, but must not consume a concurrent
// withdrawal's right to clear the same verified provider.
enum Quit {
    Running,
    Handoff,
    Preserved,
    Closed,
}

enum Request {
    Handoff,
    Preserve,
    Relaunch,
    Stop,
    Revoke,
}

impl Quit {
    fn step(&mut self, request: Request) -> Option<Policy> {
        match (&*self, request) {
            (Self::Closed, _) => return None,
            (_, Request::Revoke) => (),
            (Self::Preserved, _) => return None,
            (_, Request::Handoff) => {
                *self = Self::Handoff;
                return None;
            }
            (Self::Handoff, Request::Stop | Request::Preserve) => {
                *self = Self::Closed;
                return Some(Policy::Handoff);
            }
            (_, Request::Preserve | Request::Relaunch) => {
                *self = Self::Preserved;
                return None;
            }
            (_, Request::Stop) => (),
        }
        *self = Self::Closed;
        Some(Policy::Clear)
    }
}

pub(crate) fn request_handoff() {
    if let Ok(mut state) = QUIT.write() {
        let effect = state.step(Request::Handoff);
        debug_assert!(effect.is_none());
    }
}

pub(crate) fn quit(exit: Exit) -> Outcome {
    let Some(b) = ACTIVE.get() else {
        return Outcome::Refused;
    };
    // Wait outside the write lock so the verifier can check bound().
    let keep = matches!(exit, Exit::Host { .. }) && account::finish_renewal();
    let Ok(mut state) = QUIT.write() else {
        return Outcome::Refused;
    };
    let request = match exit {
        Exit::End => Request::Revoke,
        _ if !keep || !crate::surfaces::sigma::boundary::permitted() => Request::Revoke,
        Exit::Host { .. } if !crate::background_notice::ends_app() => Request::Relaunch,
        Exit::Host {
            stop_service: false,
        } => Request::Preserve,
        Exit::Host { .. } => Request::Stop,
    };
    let Some(policy) = state.step(request) else {
        if matches!(*state, Quit::Preserved) {
            trace(
                &b.root,
                if crate::background_notice::ends_app() {
                    "preserved"
                } else {
                    "preserved-relaunch"
                },
            );
            return Outcome::Preserved;
        }
        return Outcome::Refused;
    };
    if !b.owned {
        trace(&b.root, "preserved-external");
        return Outcome::Preserved;
    }
    if account::retiring().is_none_or(|g| stop(b, policy, g).is_err()) {
        trace(&b.root, "stop-refused");
        return Outcome::Refused;
    }
    Outcome::Stopped
}

/// Authenticated metadata only. This must not re-enter the client's routing policy.
pub(crate) fn history(path: &str) -> Option<Value> {
    let b = ACTIVE.get()?;
    let (info, hash) = read(&b.file).ok()?;
    if hash != b.stamp.registration || info.url != b.origin || !same(&b.file, &b.stamp) || !crate::surfaces::sigma::boundary::permitted() {
        return None;
    }
    let reply = get(&info, path).ok()?;
    (crate::surfaces::sigma::boundary::permitted() && same(&b.file, &b.stamp)).then_some(reply)
}

/// Re-resolve the selected agent before any delayed mutation, including inbox replay.
pub(crate) fn verify_target(id: &str, agent: &str, directory: &Path) -> bool {
    let Some(b) = ACTIVE.get() else { return false };
    let Ok((info, hash)) = read(&b.file) else {
        return false;
    };
    if hash != b.stamp.registration || !same(&b.file, &b.stamp) || info.url != b.origin || !identity::authorized(agent) || !crate::surfaces::sigma::boundary::live() {
        return false;
    }
    let Ok(reply) = get(&info, &format!("/api/session/{id}")) else {
        return false;
    };
    let row = &reply["data"];
    row["id"] == id
        && row["agent"] == agent
        && row["location"]["directory"].as_str() == directory.to_str()
        && same(&b.file, &b.stamp)
        && crate::surfaces::sigma::boundary::live()
}

pub(crate) fn managed() -> bool {
    ACTIVE.get().is_some_and(|v| v.owned)
}
// Retirement-only entry point. Never start or attach a service here.
// Accept only the issuer's current grant for the pinned generation and its exact election.
pub(crate) fn retire(g: &Grant) -> Check<()> {
    if !g.current()
        || g.version != stage::VERSION
        || g.pid != 0
        || !g.registration.is_empty()
        || !crate::surfaces::sigma::boundary::matches(g)
    {
        return Err(BIND);
    }
    let root = g.scope.join("e");
    directory(&root)?;
    let file = root.join("state/opencode").join(FILE);
    let db = root.join("data/opencode").join(DB);
    let guard = lock(&root)?;
    if pending(&root).try_exists().map_err(|_| OWNER)? {
        return Err(OWNER);
    }
    let launch = recovery::resume(g, &root, &file, &db)?;
    if let Some(launch) = &launch {
        // A fresh credential cannot attach to the previous provider. Finish the
        // interrupted election solely to verify ownership before stopping it.
        recovery::wait(g, &file, &db, launch)?;
    }
    if !file.try_exists().map_err(|_| OWNER)? && !lease(&root).try_exists().map_err(|_| OWNER)? {
        return mac::vacant(&db, port(&g.origin)?);
    }
    let (info, registration) = read(&file)?;
    if info.url != g.origin {
        return Err(OWNER);
    }
    let (created, node) = mac::inspect(&info, &db, port(&g.origin)?)?;
    let stamp = Stamp::new(g, info.pid, created, registration);
    if let Some(launch) = &launch {
        if info.pid != launch.pid
            || created != launch.created
            || node != stage::path(&root).join("opencode-cli")
        {
            return Err(OWNER);
        }
        mac::binary(&node, stage::NODE)?;
        authenticated(&info)?;
        if get(&info, "/global/config")?["clerk_code"] != g.subject {
            return Err(BIND);
        }
        recovery::publish(g, &root, &file, launch, &stamp)?;
    }
    if !owns(&root, &stamp) {
        return Err(OWNER);
    }
    drop(guard);
    stop(
        &Bound {
            root,
            file,
            stamp,
            origin: g.origin.clone(),
            owned: true,
        },
        Policy::Clear,
        g,
    )
}

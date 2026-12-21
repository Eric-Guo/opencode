//! The launch envelope selects a scope. Real access requires independent THAPE verification.
//! An explicit grant pins a running registration. A managed grant delegates cold election to Rune.
use serde::Deserialize;
use std::io::{BufRead, Read};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, Instant, UNIX_EPOCH};
use std::{env, fs, io, thread};

#[derive(Deserialize, PartialEq)]
pub(crate) struct Grant {
    pub(crate) scope: PathBuf,
    pub(crate) subject: String,
    pub(crate) generation: String,
    expires: u64,
    pub(crate) registration: String,
    pub(crate) origin: String,
    pub(crate) version: String,
    pub(crate) pid: u32,
    #[serde(default)]
    pub(crate) skill: Option<String>,
    #[serde(default)]
    pub(crate) tool: Option<String>,
}

static ACTIVE: OnceLock<Grant> = OnceLock::new();

impl Grant {
    pub(crate) fn current(&self) -> bool {
        // Credentials expire on the real clock even when a fixture clock is active.
        UNIX_EPOCH.elapsed()
            .is_ok_and(|now| self.expires > now.as_secs()) && self.owns_profile()
    }

    // Expiry withdraws all access. The same issuer can still shut down its
    // exact election until the active record or either profile owner changes.
    pub(crate) fn owns_profile(&self) -> bool {
        let Some(parent) = self.scope.parent() else {
            return false;
        };
        if ["r/rune/owner", "e/owner"].iter().any(|name| {
            fs::read_to_string(self.scope.join(name)).as_ref().ok() != Some(&self.subject)
        }) {
            return false;
        }
        fs::read(parent.join("active.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Grant>(&bytes).ok())
            .is_some_and(|active| active == *self)
    }

    #[cfg(target_os = "macos")]
    pub(super) fn transition(&self) -> Option<PathBuf> {
        Some(self.scope.parent()?.join("transition.pending"))
    }

    #[cfg(target_os = "macos")]
    pub(super) fn binding(&self) -> Option<String> {
        let data =
            serde_json::to_vec(&(&self.scope, &self.subject, &self.generation, &self.origin))
                .ok()?;
        Some(
            rune_sha::Sha256::digest(&data)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
        )
    }

    #[cfg(target_os = "macos")]
    fn ending(&self) -> Option<bool> {
        let path = self.transition()?;
        if path.try_exists().ok()? {
            return (path.canonicalize().ok()? == path
                && fs::read_to_string(path).ok()? == self.binding()?)
            .then_some(true);
        }
        // A crash after publishing retirement but before unlinking the
        // issuer pin must also resume sign-out, never normal admission.
        let retired = self.scope.join("retired");
        Some(retired.try_exists().ok()? && fs::read_to_string(retired).ok()? == self.binding()?)
    }

    #[cfg(target_os = "macos")]
    pub(super) fn mark_end(&self) -> Option<()> {
        if !self.owns_profile() || !super::boundary::matches(self) {
            return None;
        }
        let path = self.transition()?;
        let root = path.parent()?;
        let pin = root.join("service.binding");
        if pin.canonicalize().ok()? != pin {
            return None;
        }
        // Publish the complete, immutable issuer pin before waiting on the
        // issuer lock. A timeout must survive this host's process exit.
        match fs::hard_link(pin, &path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(_) => return None,
        }
        fs::File::open(root).ok()?.sync_all().ok()?;
        self.ending()?.then_some(())
    }

    fn boundary(&self) -> Option<()> {
        if self.subject.is_empty() || self.generation.is_empty() || !self.current() {
            return None;
        }
        #[cfg(target_os = "macos")]
        self.ending()?;
        let app = self.scope.join("r");
        let service = self.scope.join("e");
        for (key, path) in [
            ("RUNE_DIRS_ROOT", app.join("rune")),
            ("USERPROFILE", app.join("home")),
            ("HOME", app.join("home")),
            ("APPDATA", app.join("roaming")),
            ("LOCALAPPDATA", app.join("local")),
            ("XDG_DATA_HOME", app.join("data")),
            ("XDG_CONFIG_HOME", app.join("config")),
            ("XDG_CACHE_HOME", app.join("cache")),
            ("XDG_STATE_HOME", service.join("state")),
        ] {
            if env::var_os(key)? != path.as_os_str() {
                return None;
            }
        }
        let args: Vec<_> = env::args().collect();
        let managed = cfg!(target_os = "macos") && args.iter().any(|a| a == "--sigma-managed");
        if args
            .iter()
            .any(|v| v.starts_with("--dirs-root") || v.starts_with("--server="))
            || args.iter().filter(|v| *v == "--server").count() != usize::from(!managed)
            || !managed
                && !args
                    .windows(2)
                    .any(|p| p[0] == "--server" && p[1] == self.origin)
            || [
                "THAPE_SSO_BEARER_API_KEY",
                "SIGMA_AES_128_ECB_KEY",
                "OPENCODE_SERVER_PASSWORD",
                "OPENCODE_DESKTOP_SERVER_CHANNEL",
                "OPENCODE_SERVER_URL",
                "OPENCODE_CONFIG_DIR",
                "OPENCODE_RUNE_LOCAL_CHANNEL",
                "OPENCODE_DB",
                "OPENCODE_CHANNEL",
                "OPENCODE_TS_BIN",
            ]
            .iter()
            .any(|key| env::var_os(key).is_some())
        {
            return None;
        }
        let port: u16 = self
            .origin
            .strip_prefix("http://127.0.0.1:")?
            .parse()
            .ok()?;
        if port == 0 || self.origin != format!("http://127.0.0.1:{port}") {
            return None;
        }
        Some(())
    }
}

fn permit() -> Option<Grant> {
    if env::var_os("SIGMA_EXPERIMENT_PIPE").is_none() {
        return None;
    }
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(8192)
        .read_until(b'\n', &mut bytes)
        .ok()?;
    let grant: Grant = serde_json::from_slice(&bytes).ok()?;
    grant.boundary()?;
    Some(grant)
}

#[cfg(target_os = "macos")]
use crate::servers::sidecar::sigma;

fn admit() -> Result<Grant, &'static str> {
    let grant = permit().ok_or(opencode_desktop_tab_rs::LOCKED)?;
    #[cfg(target_os = "macos")]
    {
        let locked = opencode_desktop_tab_rs::LOCKED;
        let _guard = super::boundary::exclusive(&grant).ok_or(locked)?;
        let ending = grant.ending().ok_or(locked)?;
        if ending || crate::flag("--sigma-retire") {
            if !super::boundary::matches(&grant) || !crate::flag("--sigma-managed") {
                std::process::exit(45)
            }
            // Resume only the matching owner's sign-out. Never read a saved
            // credential, restore tabs or connect a new provider on this path.
            let old = ACTIVE.get_or_init(|| grant);
            let stopped = sigma::retire(old).is_ok();
            let cleared = (ending || stopped) && sigma::identity::clear_owner(old).is_ok();
            let released = stopped && cleared && super::boundary::release(old).is_some();
            std::process::exit(if released { 42 } else { 45 })
        }
        let tabs = super::routes::policy()?;
        let pinned = crate::flag("--sigma-managed") && super::boundary::matches(&grant);
        sigma::identity::start(&grant)?;
        super::boundary::claim(&grant).ok_or(locked)?;
        // The managed provider reads its credential only at launch. Never give
        // a reauthenticated window an old provider, even for the same subject.
        if pinned && sigma::identity::replacing() {
            sigma::retire(&grant)?;
        }
        sigma::connect(&grant)
            .and_then(|()| super::routes::initialize(&grant, tabs))
            .and_then(|()| sigma::identity::commit(&grant))
            .inspect_err(|_| {
                if grant.scope.join("renewal.pending").exists() {
                    sigma::identity::retire_denied(&grant);
                }
            })?;
        if !super::boundary::install() {
            return Err(opencode_desktop_tab_rs::LOCKED);
        }
    }
    #[cfg(not(target_os = "macos"))]
    return Err(opencode_desktop_tab_rs::LOCKED);
    Ok(grant)
}

#[cfg(target_os = "macos")]
pub(crate) fn current() -> Option<&'static Grant> {
    ACTIVE.get().filter(|g| g.current())
}

#[cfg(target_os = "macos")]
pub(crate) fn retiring() -> Option<&'static Grant> {
    ACTIVE.get().filter(|g| g.owns_profile() && super::boundary::matches(g))
}

// The watchdog fences dispatch even if the verifier or Keychain stalls.
// A host quit joins an in-flight renewal before deciding whether to preserve
// the provider. A new check must never start after that decision.
pub(super) const DEADLINE: Duration = Duration::from_secs(14);
enum Renewal {
    Idle,
    Checking(Instant),
    Denied,
    Closed,
}
enum Event {
    Begin,
    Complete(bool),
    Close,
}
enum Action {
    Verify,
    Wait,
    Withdraw,
    Done,
}
static RENEWAL: std::sync::Mutex<Renewal> = std::sync::Mutex::new(Renewal::Idle);

impl Renewal {
    fn fresh(&self) -> bool {
        match self {
            Self::Checking(limit) => Instant::now() < *limit,
            Self::Denied => false,
            Self::Idle | Self::Closed => true,
        }
    }

    fn step(&mut self, event: Event) -> Action {
        if !self.fresh() {
            *self = Self::Denied;
            return Action::Withdraw;
        }
        match (&*self, event) {
            (Self::Idle, Event::Begin) => {
                *self = Self::Checking(Instant::now() + DEADLINE);
                return Action::Verify;
            }
            (Self::Checking(_), Event::Complete(true)) => *self = Self::Idle,
            (Self::Checking(_), Event::Complete(false)) => {
                *self = Self::Denied;
                return Action::Withdraw;
            }
            (Self::Checking(_), _) => return Action::Wait,
            (_, Event::Close) => *self = Self::Closed,
            _ => (),
        }
        Action::Done
    }
}

pub(super) fn fresh() -> bool {
    RENEWAL.lock().is_ok_and(|state| state.fresh())
}

#[cfg(target_os = "macos")]
fn advance(event: Event) -> Action {
    RENEWAL
        .lock()
        .map_or(Action::Withdraw, |mut state| state.step(event))
}

#[cfg(target_os = "macos")]
pub(crate) fn finish_renewal() -> bool {
    while super::boundary::permitted() {
        match advance(Event::Close) {
            Action::Wait => thread::sleep(Duration::from_millis(40)),
            Action::Done => return current().is_some_and(super::boundary::matches),
            _ => return false,
        }
    }
    false
}

/// Run before storage, URL handling, plugin startup and single-instance forwarding.
pub(crate) fn enter() -> bool {
    let grant = match admit() {
        Ok(g) => g,
        Err(reason) => {
            static REASON: OnceLock<&str> = OnceLock::new();
            let _ = REASON.set(reason);
            rune::run(rune::AppSpec::new(
                "SigmaAgents",
                (420.0, 180.0),
                || (),
                |_, _| {
                    rune::col()
                        .key("sigma-locked")
                        .center()
                        .w_full()
                        .h_full()
                        .child(rune::text(
                            *REASON.get().unwrap_or(&opencode_desktop_tab_rs::LOCKED),
                        ))
                },
            ));
            return false;
        }
    };
    opencode_kit::model::enable_generated_files();
    let current = ACTIVE.get_or_init(|| grant);
    #[cfg(target_os = "macos")]
    thread::spawn(move || {
        let mut next = Instant::now() + Duration::from_secs(60);
        while current.current() && super::boundary::matches(current) && fresh() {
            if !sigma::bound() {
                if sigma::ending() {
                    return;
                }
                break;
            }
            if Instant::now() >= next {
                match advance(Event::Begin) {
                    Action::Verify => {
                        next = Instant::now() + Duration::from_secs(60);
                        thread::spawn(move || {
                            let ok = sigma::identity::renew(current);
                            if matches!(advance(Event::Complete(ok)), Action::Withdraw) {
                                super::boundary::withdraw();
                            }
                        });
                    }
                    Action::Done => return,
                    Action::Withdraw => break,
                    Action::Wait => (),
                }
            }
            thread::sleep(Duration::from_millis(200));
        }
        super::boundary::revoke();
    });
    true
}

// A denied End must survive process exit. Only a verified clear by this binding can
// remove its barrier. A preserved external service needs the original issuer to retire it.
#[cfg(target_os = "macos")]
fn end_code() -> Option<i32> {
    let grant = current()?;
    grant.mark_end()?;
    if !super::boundary::ending_locked(grant) || !super::boundary::matches(grant) {
        return None;
    }
    let outcome = sigma::quit(sigma::Exit::End);
    if !sigma::identity::forget() {
        return None;
    }
    match outcome {
        sigma::Outcome::Stopped => {
            super::boundary::release(grant)?;
            Some(42)
        }
        sigma::Outcome::Preserved => Some(44),
        _ => None,
    }
}

pub(super) fn end() -> ! {
    crate::storage::flush(opencode_storage::FlushReason::SessionEnd, true);
    #[cfg(target_os = "macos")]
    std::process::exit(end_code().unwrap_or_else(|| {
        // Failed credential cleanup or issuer contention cannot authorize a
        // release. Still retire the exact provider if independently verified.
        sigma::quit(sigma::Exit::End);
        45
    }));
    #[cfg(not(target_os = "macos"))]
    std::process::exit(44)
}

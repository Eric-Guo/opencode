//! Synthetic issuer over an inherited pipe. The issuer selects one scope, never a service credential.
//! An explicit grant pins a running registration. A managed grant delegates cold election to Rune.
#[cfg(not(target_os = "macos"))]
use opencode_kit::{async_task::block_on_fast, client::Server};
#[cfg(not(target_os = "macos"))]
use rune_sha::Sha256;
use serde::Deserialize;
#[cfg(not(target_os = "macos"))]
use serde_json::Value;
use std::io::{BufRead, Read};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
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
        let Some(parent) = self.scope.parent() else {
            return false;
        };
        let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else {
            return false;
        };
        if self.expires <= now.as_secs()
            || ["r/rune/owner", "e/owner"].iter().any(|name| {
                fs::read_to_string(self.scope.join(name)).as_ref().ok() != Some(&self.subject)
            })
        {
            return false;
        }
        fs::read(parent.join("active.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Grant>(&bytes).ok())
            .is_some_and(|active| active == *self)
    }

    #[cfg(target_os = "macos")]
    fn transition(&self) -> Option<PathBuf> {
        Some(self.scope.parent()?.join("transition.pending"))
    }

    #[cfg(target_os = "macos")]
    fn binding(&self) -> Option<String> {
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

    fn boundary(&self) -> Option<()> {
        if self.subject.is_empty() || self.generation.is_empty() || !self.current() {
            return None;
        }
        #[cfg(target_os = "macos")]
        if let Some(marker) = self.transition() {
            if marker.try_exists().ok()? && fs::read_to_string(&marker).ok()? != self.binding()? {
                return None;
            }
        } else {
            return None;
        }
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

    #[cfg(not(target_os = "macos"))]
    fn matches(&self) -> Option<()> {
        let service = self.scope.join("e");
        let bytes = fs::read(
            service
                .join("state/opencode")
                .join(option_env!("OPENCODE_RUNE_SERVICE_FILE")?),
        )
        .ok()?;
        let hash: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if hash != self.registration {
            return None;
        }
        let record: Value = serde_json::from_slice(&bytes).ok()?;
        if record["url"] != self.origin
            || record["pid"] != self.pid
            || record["version"] != self.version
            || record["password"].as_str()?.is_empty()
        {
            return None;
        }
        let server = Server::new(&self.origin);
        let info = block_on_fast(server.read("/api/info")).ok()?;
        if info["pid"] != self.pid || info["version"] != self.version {
            return None;
        }
        // A consistency check only. Global config can be overridden by a document.
        let config = block_on_fast(server.read("/global/config")).ok()?;
        (config["clerk_code"] == self.subject && self.current()).then_some(())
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
    sigma::connect(&grant)?;
    #[cfg(not(target_os = "macos"))]
    grant.matches().ok_or(opencode_desktop_tab_rs::LOCKED)?;
    Ok(grant)
}

#[cfg(target_os = "macos")]
pub(crate) fn current() -> Option<&'static Grant> {
    ACTIVE.get().filter(|g| g.current())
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
    let current = ACTIVE.get_or_init(|| grant);
    thread::spawn(move || {
        while current.current() {
            #[cfg(target_os = "macos")]
            if !sigma::bound() {
                break;
            }
            thread::sleep(Duration::from_millis(200));
        }
        // Loss of the grant ends the entire client, including every window and worker.
        std::process::exit(43);
    });
    true
}

// A denied End must survive process exit. Only a verified clear by this binding can
// remove its barrier. A preserved external service needs the original issuer to retire it.
#[cfg(target_os = "macos")]
fn end_code() -> Option<i32> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let grant = current()?;
    let path = grant.transition()?;
    let id = grant.binding()?;
    if !path.try_exists().ok()? {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .ok()?;
        file.write_all(id.as_bytes()).ok()?;
        file.sync_all().ok()?;
    }
    if fs::read_to_string(&path).ok()? != id {
        return None;
    }
    match sigma::quit(sigma::Exit::End) {
        sigma::Outcome::Stopped if grant.current() && fs::read_to_string(&path).ok()? == id => {
            fs::remove_file(path).ok()?;
            Some(42)
        }
        sigma::Outcome::Preserved => Some(44),
        _ => None,
    }
}

pub(super) fn end() -> ! {
    crate::storage::flush(opencode_storage::FlushReason::SessionEnd, true);
    #[cfg(target_os = "macos")]
    std::process::exit(end_code().unwrap_or(45));
    #[cfg(not(target_os = "macos"))]
    std::process::exit(44)
}

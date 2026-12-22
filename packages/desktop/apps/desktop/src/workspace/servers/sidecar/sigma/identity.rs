//! Dev-only credential boundary. The matched TypeScript executable is the authority.
//! The issuer passes an optional environment credential in a separate stdin frame.
//! The Rune process and the managed service never receive a bearer in their environment.
use super::*;
use crate::surfaces::sigma::boundary;
use rune::edit::Wiped;
use security_framework::os::macos::keychain::SecKeychain;
use std::io::Read;
use std::process::{Command, Stdio};

const KEYCHAIN: &str = "Locked · Development Keychain unavailable";
const DENIED: &str = "Locked · Account not authorized. Sign in again.";
const NETWORK: &str = "Locked · Sign-in unavailable. Check the network and retry.";
const PLM_CATALOG: &str = "https://plm.thape.com.cn/my_todo.json";
static PENDING: std::sync::Mutex<Option<Wiped>> = std::sync::Mutex::new(None);
static SOURCE: OnceLock<Source> = OnceLock::new();

enum Source {
    Fixture,
    Thape {
        key: String,
        hidden: Vec<String>,
        barrier: PathBuf,
    },
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Reply {
    Verified {
        subject: String,
        hidden: Vec<String>,
        #[serde(default)]
        meeting: bool,
    },
    Rejected,
    Denied,
    Unavailable,
}

// HOME stays sandboxed. Resolve just the user's current keychain location, never
// the contents, then perform every secret operation in process through Security.framework.
fn store() -> Check<SecKeychain> {
    let location = Command::new("/usr/bin/security")
        .args(["default-keychain", "-d", "user"])
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| KEYCHAIN)?;
    let path = Path::new(
        std::str::from_utf8(&location.stdout)
            .map_err(|_| KEYCHAIN)?
            .trim()
            .trim_matches('"'),
    );
    if !location.status.success() || !path.is_absolute() || !path.is_file() {
        return Err(KEYCHAIN);
    }
    SecKeychain::open(path).map_err(|_| KEYCHAIN)
}

fn saved(key: &str) -> Check<Option<Wiped>> {
    match store()?.find_generic_password(key, "dev") {
        Ok((record, _)) => std::str::from_utf8(record.as_ref())
            .map(|v| Some(Wiped(v.to_owned())))
            .map_err(|_| KEYCHAIN),
        Err(e) if e.code() == -25300 => Ok(None),
        Err(_) => Err(KEYCHAIN),
    }
}

fn clear(key: &str) -> Check<()> {
    match store()?.find_generic_password(key, "dev") {
        Ok((_, item)) => item.delete(),
        Err(e) if e.code() == -25300 => return Ok(()),
        Err(_) => return Err(KEYCHAIN),
    }
    saved(key)?.is_none().then_some(()).ok_or(KEYCHAIN)
}

fn verify(g: &Grant, token: &Wiped) -> Check<Vec<String>> {
    if token.0.is_empty() || token.0.len() > 8192 || token.0 == "revoked" {
        return Err(DENIED);
    }
    let node = std::env::current_exe()
        .map_err(|_| PAIR)?
        .parent()
        .ok_or(PAIR)?
        .join("Resources/opencode-cli");
    mac::binary(&node, stage::NODE)?;
    let mut cmd = Command::new("/bin/sh");
    cmd.args([
        "-c",
        r#"export SIGMA_RUNE_CHANNEL=3:$$; exec 3<&0 </dev/null; exec "$@""#,
        "sigma",
    ])
    .arg(&node);
    cmd.env_clear()
        .envs(std::env::vars().filter(|(k, _)| {
            matches!(
                k.as_str(),
                "HOME"
                    | "TMPDIR"
                    | "XDG_CONFIG_HOME"
                    | "XDG_DATA_HOME"
                    | "XDG_STATE_HOME"
                    | "XDG_CACHE_HOME"
                    | "HTTPS_PROXY"
                    | "HTTP_PROXY"
                    | "NO_PROXY"
                    | "https_proxy"
                    | "http_proxy"
                    | "no_proxy"
                    | "ALL_PROXY"
                    | "all_proxy"
                    | "NODE_EXTRA_CA_CERTS"
                    | "SSL_CERT_FILE"
            )
        }))
        .env("NODE_USE_SYSTEM_CA", "1")
        .env("NODE_USE_ENV_PROXY", "1")
        .env("SIGMA_RUNE_AUTH", "verify")
        .arg("--sigma-rune-verify")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| PAIR)?;
    let mut writer = child.stdin.take().ok_or(PAIR)?;
    let send = writeln!(writer, "sigma-rune/1 verify\n{}", token.0);
    drop(writer);
    let limit = Instant::now() + Duration::from_secs(12);
    while child.try_wait().map_err(|_| NETWORK)?.is_none() {
        if Instant::now() >= limit || !g.current() || !boundary::permitted() {
            let _kill = child.kill();
            let _reap = child.wait();
            return Err(NETWORK);
        }
        thread::sleep(Duration::from_millis(40));
    }
    let out = child.wait_with_output().map_err(|_| NETWORK)?;
    if out.status.code() == Some(48) && g.current() {
        return Err(DENIED);
    }
    if send.is_err() || !out.status.success() || !g.current() {
        return Err(BIND);
    }
    match serde_json::from_slice(&out.stdout).map_err(|_| NETWORK)? {
        Reply::Verified { subject, mut hidden, meeting } if subject == g.subject => {
            // An older verifier removed Meeting from the list. Absence alone grants nothing.
            if !meeting && !hidden.iter().any(|id| id == "plm-meeting") {
                hidden.push("plm-meeting".into());
            }
            Ok(hidden)
        }
        Reply::Unavailable => Err(NETWORK),
        Reply::Rejected | Reply::Denied | Reply::Verified { .. } => Err(DENIED),
    }
}

pub(crate) fn start(g: &Grant) -> Check<()> {
    let fixture = std::env::args().any(|s| s == "--sigma-fixture");
    let source = match std::env::var_os("SIGMA_EXPERIMENT_PIPE").as_deref().and_then(std::ffi::OsStr::to_str) {
        Some("fixture-v3") if fixture && cfg!(debug_assertions) && g.subject.len() == 32 => {
            Source::Fixture
        }
        Some("thape-v3") if !fixture && g.subject.len() == 64 => {
            let key = namespace(g)?;
            let mut input = Wiped(String::new());
            std::io::stdin()
                .lock()
                .take(8193)
                .read_to_string(&mut input.0)
                .map_err(|_| BIND)?;
            if input.0.len() > 8192 {
                return Err(BIND);
            }
            let barrier = g.scope.join("renewal.pending");
            let pending = barrier.try_exists().map_err(|_| KEYCHAIN)?;
            let prior = if crate::flag("--sigma-reauth") && !input.0.is_empty() {
                // Never reuse the old provider key after an expired or denied grant.
                // Commit clears this only after independent verification and election.
                if !pending {
                    arm(&barrier)?;
                }
                None
            } else if pending {
                retire_denied(g);
                return Err(DENIED);
            } else {
                saved(&key)?
            };
            let token = prior.as_ref().unwrap_or(&input);
            let hidden = verify(g, token).inspect_err(|e| {
                if *e == DENIED && g.current() {
                    if !pending && arm(&barrier).is_err() {
                        trace(&g.scope.join("e"), "renewal-marker-failed");
                    }
                    retire_denied(g);
                    if reject(&key).is_err() {
                        trace(&g.scope.join("e"), "credential-removal-failed");
                    }
                }
            })?;
            if prior.is_none() {
                *PENDING.lock().map_err(|_| BIND)? = Some(input);
            }
            Source::Thape {
                key,
                hidden,
                barrier,
            }
        }
        _ => return Err(BIND),
    };
    SOURCE.set(source).map_err(|_| BIND)
}

pub(crate) fn retire_denied(g: &Grant) {
    if crate::flag("--sigma-managed") && boundary::matches(g) && super::retire(g).is_err() {
        trace(&g.scope.join("e"), "stop-refused");
    }
}

pub(crate) fn replacing() -> bool {
    PENDING.lock().is_ok_and(|token| token.is_some())
}

pub(super) fn fixture() -> bool {
    matches!(SOURCE.get(), Some(Source::Fixture))
}

pub(super) fn transfer(pipe: &mut impl Write) -> Check<()> {
    if let Some(Source::Thape { key, .. }) = SOURCE.get() {
        let guard = PENDING.lock().map_err(|_| BIND)?;
        let stored;
        let token = if let Some(value) = guard.as_ref() {
            value
        } else {
            stored = saved(key)?.ok_or(KEYCHAIN)?;
            &stored
        };
        writeln!(pipe, "sigma-rune/1 serve\n{}", token.0).map_err(|_| BIND)?;
    }
    Ok(())
}

pub(crate) fn authorized(agent: &str) -> bool {
    match SOURCE.get() {
        Some(Source::Thape { hidden, .. }) => !hidden.iter().any(|v| v == agent),
        Some(Source::Fixture) => true,
        None => false,
    }
}

// The managed service has no employee bearer in its environment. Fetch this
// fixed catalog at the credential boundary, with no renderer-supplied inputs.
pub(crate) fn meeting_catalog() -> Option<Value> {
    let Source::Thape { key, .. } = SOURCE.get()? else {
        return Some(serde_json::json!({ "grouped_by_date": {} }));
    };
    if !authorized("plm-meeting") || !boundary::live() {
        return None;
    }
    let token = saved(key).ok()??;
    if token.0 == "revoked" || !boundary::live() {
        return None;
    }
    let http = net_trust::build_agent(
        net_trust::agent_config()
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(10)))
            .build(),
    );
    let authorization = Wiped(format!("Bearer {}", token.0));
    let mut response = http
        .get(PLM_CATALOG)
        .header("Accept", "application/json")
        .header("Authorization", authorization.0.as_str())
        .call()
        .ok()?;
    if response.status().as_u16() != 200 || !boundary::live() {
        return None;
    }
    let data = net_trust::read_body_bytes_limited(response.body_mut(), 8 << 20).ok()?;
    serde_json::from_slice(&data).ok()
}

// Require explicit reauthentication after a crash or failed invalidation.
// Install the barrier before verification, while the issuer is still trusted.
fn arm(path: &Path) -> Check<()> {
    let f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| KEYCHAIN)?;
    f.sync_all().map_err(|_| KEYCHAIN)?;
    sync_parent(path)
}

fn sync_parent(path: &Path) -> Check<()> {
    File::open(path.parent().ok_or(KEYCHAIN)?)
        .and_then(|f| f.sync_all())
        .map_err(|_| KEYCHAIN)
}

fn disarm(path: &Path) -> Check<()> {
    if path.try_exists().map_err(|_| KEYCHAIN)? {
        regular(path)?;
        fs::remove_file(path).map_err(|_| KEYCHAIN)?;
        sync_parent(path)?;
    }
    Ok(())
}

pub(crate) fn renew(g: &Grant) -> bool {
    let Some(Source::Thape {
        key,
        hidden,
        barrier,
    }) = SOURCE.get()
    else {
        return fixture();
    };
    let Some(_guard) = boundary::renewal_lock(g) else {
        return false;
    };
    if !boundary::live() || arm(barrier).is_err() {
        return false;
    }
    let result = saved(key).and_then(|v| {
        if !boundary::live() {
            return Err(BIND);
        }
        verify(g, &v.ok_or(KEYCHAIN)?)
    });
    if let Ok(now) = &result
        && now == hidden
        && super::capabilities::renew(g)
        && boundary::live()
        && disarm(barrier).is_ok()
    {
        return true;
    }
    // No personal dispatch while the verifier's result is being persisted.
    // In particular an outbox retry can fall between this point and the next tick.
    boundary::withdraw();
    match result {
        Err(DENIED) => {
            // Leave the durable barrier in place even if Keychain fails or hangs.
            let _rejected = reject(key);
        }
        Err(NETWORK) if g.current() && boundary::matches(g) => {
            // Only a new process may try the saved credential again.
            let _disarmed = disarm(barrier);
        }
        _ => (),
    }
    false
}

pub(crate) fn forget() -> bool {
    match SOURCE.get() {
        Some(Source::Thape { key, barrier, .. }) => clear(key).is_ok() && disarm(barrier).is_ok(),
        Some(Source::Fixture) => true,
        None => false,
    }
}

fn namespace(g: &Grant) -> Check<String> {
    Ok(format!(
        "dev.sigmaagents.rune.{}",
        digest(g.scope.as_os_str().as_encoded_bytes())
    ))
}
pub(crate) fn clear_owner(g: &Grant) -> Check<()> {
    if g.subject.len() == 64 {
        clear(&namespace(g)?)?;
        disarm(&g.scope.join("renewal.pending"))?;
    }
    Ok(())
}
fn reject(key: &str) -> Check<()> {
    store()?
        .set_generic_password(key, "dev", b"revoked")
        .map_err(|_| KEYCHAIN)
}
pub(super) fn failure(code: u8) -> Check<()> {
    if code == 46
        && let Some(Source::Thape { key, barrier, .. }) = SOURCE.get()
    {
        if !barrier.try_exists().map_err(|_| KEYCHAIN)? {
            arm(barrier)?;
        }
        reject(key)?;
        return Err(DENIED);
    }
    if code == 47 {
        return Err(NETWORK);
    }
    Err(OWNER)
}
pub(crate) fn commit(g: &Grant) -> Check<()> {
    if !g.current() || !bound() {
        return Err(BIND);
    }
    if let Some(Source::Thape { key, barrier, .. }) = SOURCE.get()
        && let Some(token) = PENDING.lock().map_err(|_| BIND)?.take()
    {
        store()?
            .set_generic_password(key, "dev", token.0.as_bytes())
            .map_err(|_| KEYCHAIN)?;
        disarm(barrier)?;
    }
    Ok(())
}

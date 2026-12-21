//! One reviewed dev pair, published as a directory. No fallback resolver or sweeping cleanup.
use super::super::{cli, shell_env};
use super::*;
use std::collections::BTreeMap;
use std::process::{Command, Stdio};

pub(super) const NODE: &str = "2c333a48dd3bd0b9c5bbd0c27c8bd7e09d009d15f6ed15375056479741b85ecf";
const RUST: &str = "1b834265b14987f8f614b7954b8f94a024092d84f822663489be1f2b2390c6ae";
pub(super) const VERSION: &str = "0.0.0-dev-202612220143";
pub(super) type Env = BTreeMap<String, String>;
const PROXY: &[&str] = &[
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
];

fn safe_env(key: &str) -> bool {
    PROXY.contains(&key)
        || matches!(
            key,
            "SHELL"
                | "LANG"
                | "PATH"
                | "TZ"
                | "OPENCODE_DISABLE_AUTOUPDATE"
                | "OPENCODE_DISABLE_MODELS_FETCH"
                | "OPENCODE_DISABLE_DEFAULT_PLUGINS"
                | "OPENCODE_DISABLE_LSP_DOWNLOAD"
        )
}

fn environment(g: &Grant, root: &Path, file: &Path) -> Check<Env> {
    let mut env = shell_env::login_env().ok_or(ENV)?;
    env.retain(|k, _| safe_env(k));
    for (k, dir) in [
        ("HOME", "home"),
        ("USERPROFILE", "home"),
        ("TMPDIR", "tmp"),
        ("OPENCODE_TEST_HOME", "home"),
        ("XDG_STATE_HOME", "state"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_CONFIG_HOME", "config"),
        ("OPENCODE_CONFIG_DEFAULTS_DIR", "defaults"),
        ("OPENCODE_CONFIG_DIR", "custom"),
    ] {
        let path = root.join(dir);
        directory(&path)?;
        env.insert(k.into(), path.to_str().ok_or(ROOT)?.into());
    }
    let config = root.join("custom").join(FILE);
    if config.try_exists().map_err(|_| ENV)? {
        regular(&config)?;
        let raw: Value =
            serde_json::from_slice(&fs::read(&config).map_err(|_| ENV)?).map_err(|_| ENV)?;
        // The server reapplies its saved environment. Reject overrides of the identity,
        // database, registration, TLS verification, command and search roots before launch.
        if let Some(saved) = raw.get("env") {
            let map = saved.as_object().ok_or(ENV)?;
            if map
                .iter()
                .any(|(k, v)| !PROXY.contains(&k.as_str()) || !v.is_string())
            {
                return Err(ENV);
            }
        }
        // The dev service stores its generated credential here on first use.
        // Do not forward it as an argument, environment variable or log field.
        if raw
            .get("password")
            .is_some_and(|v| v.as_str().is_none_or(str::is_empty))
        {
            return Err(ENV);
        }
        if raw
            .as_object()
            .ok_or(ENV)?
            .keys()
            .any(|k| !matches!(&**k, "env" | "cors" | "password"))
        {
            return Err(ENV);
        }
    }
    let saved = shell_env::saved_service_env(file, &env).unwrap_or_default();
    shell_env::apply_saved_service_env(&mut env, saved);
    for (k, v) in [
        ("OPENCODE_CHANNEL", "dev"),
        ("OPENCODE_DB", DB),
        ("OPENCODE_CLIENT", "desktop"),
        ("OPENCODE_DISABLE_AUTOUPDATE", "1"),
        ("NODE_USE_SYSTEM_CA", "1"),
        ("NODE_USE_ENV_PROXY", "1"),
    ] {
        env.insert(k.into(), v.into());
    }
    if super::identity::fixture() {
        env.insert("THAPE_SSO_CLERK_CODE".into(), g.subject.clone());
    }
    super::proxy::apply(root, &mut env)?;
    Ok(env)
}

pub(super) fn path(root: &Path) -> PathBuf {
    root.join("stages")
        .join(format!("{VERSION}-arm64-{}-{}", &RUST[..12], &NODE[..12]))
}

fn run(binary: &Path, env: &Env, args: &[&str], version: bool) -> Check<()> {
    let mut child = Command::new(binary)
        .args(args)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(if version {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .spawn()
        .map_err(|_| PAIR)?;
    // First execution of a freshly staged Mac binary may spend more than
    // eight seconds in image validation under concurrent cold starts.
    let until = Instant::now() + Duration::from_secs(if version { 20 } else { 8 });
    loop {
        if let Some(status) = child.try_wait().map_err(|_| PAIR)? {
            if !status.success() {
                return Err(PAIR);
            }
            break;
        }
        if Instant::now() >= until {
            // Only the still-held, unreaped version/config child is ours to cancel.
            let _kill = child.kill();
            let _reap = child.wait();
            return Err(TIME);
        }
        thread::sleep(Duration::from_millis(20));
    }
    if version {
        let out = child.wait_with_output().map_err(|_| PAIR)?;
        if cli::parse_cli_version(std::str::from_utf8(&out.stdout).map_err(|_| PAIR)?).as_deref()
            != Ok(VERSION)
        {
            return Err(PAIR);
        }
    }
    Ok(())
}
fn validate(dir: &Path, env: &mut Env) -> Check<()> {
    let node = dir.join("opencode-cli");
    let rust = dir.join("opencode-native");
    mac::binary(&node, NODE)?;
    mac::binary(&rust, RUST)?;
    env.insert("OPENCODE_TS_BIN".into(), node.to_str().ok_or(ROOT)?.into());
    run(&node, env, &["--version"], true)?;
    run(&rust, env, &["--version"], true)
}
pub(super) fn prepare(g: &Grant, root: &Path, file: &Path) -> Check<Env> {
    let dir = path(root);
    let parent = dir.parent().ok_or(ROOT)?;
    let source = std::env::current_exe()
        .map_err(|_| PAIR)?
        .parent()
        .ok_or(PAIR)?
        .join("Resources");
    let mut env = environment(g, root, file)?;
    validate(&source, &mut env)?;
    create_private(parent)?;
    if !dir.try_exists().map_err(|_| PAIR)? {
        let tmp = parent.join(format!(".publishing-{}", std::process::id()));
        fs::create_dir(&tmp).map_err(|_| PAIR)?;
        let mut publish = || -> Check<()> {
            for name in ["opencode-native", "opencode-cli"] {
                fs::copy(source.join(name), tmp.join(name)).map_err(|_| PAIR)?;
            }
            validate(&tmp, &mut env)?;
            fs::rename(&tmp, &dir).map_err(|_| PAIR)
        };
        if let Err(e) = publish() {
            // Only the two files in the exclusive scratch directory. Never delete unknown entries.
            for name in ["opencode-native", "opencode-cli"] {
                let _cleanup = fs::remove_file(tmp.join(name));
            }
            let _cleanup = fs::remove_dir(tmp);
            return Err(e);
        }
    }
    validate(&dir, &mut env)?;
    if super::identity::fixture() {
        env.insert("THAPE_SSO_CLERK_CODE".into(), g.subject.clone());
    }
    Ok(env)
}
pub(super) fn configure(root: &Path, env: &Env) -> Check<()> {
    // "service unset cors" also runs stop discovery and clears any pending terminal ticket.
    // Let the CLI edit the real isolated config, but give this one edit a new empty state root.
    let scratch = root
        .join("tmp")
        .join(format!("edit-{}", std::process::id()));
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&scratch)
        .map_err(|_| ENV)?;
    let mut edit = env.clone();
    edit.insert(
        "XDG_STATE_HOME".into(),
        scratch.to_str().ok_or(ROOT)?.into(),
    );
    let result = run(
        &path(root).join("opencode-native"),
        &edit,
        &["service", "unset", "cors"],
        false,
    );
    let _cleanup = fs::remove_dir(scratch.join("opencode"));
    let _cleanup = fs::remove_dir(scratch);
    result
}

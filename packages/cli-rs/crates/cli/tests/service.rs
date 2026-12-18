//! Runs service and pairing commands with an isolated home, channel and fake server binary.

use std::path::PathBuf;
use std::process::{Command, Output};

const WRAPPER: &str = if cfg!(windows) { "opencode-ts.cmd" } else { "opencode-ts" };

struct Sandbox {
    root: opencode_util::temp::TempDir,
}

impl Sandbox {
    fn new() -> Option<Self> {
        if Command::new("bun").arg("--version").output().is_err() {
            assert!(
                std::env::var_os("OPENCODE_RS_REQUIRE_TS").is_none(),
                "OPENCODE_RS_REQUIRE_TS is set, but skipped: bun is not on PATH"
            );
            eprintln!("skipped: bun is not on PATH");
            return None;
        }
        let sandbox = Self { root: opencode_util::temp::tempdir().unwrap() };
        for dir in ["home", "state/opencode", "config/opencode", "data", "cache", "work", "tmp"] {
            std::fs::create_dir_all(sandbox.path(dir)).unwrap();
        }
        #[cfg(unix)]
        opencode_service::ts_command::write_script(
            &sandbox.path(WRAPPER),
            "#!/bin/sh\nexec bun --no-env-file \"$TS_CLI\" \"$@\"\n",
        );
        #[cfg(windows)]
        std::fs::write(sandbox.path(WRAPPER), "@bun --no-env-file \"%TS_CLI%\" %*\r\n").unwrap();
        Some(sandbox)
    }

    fn path(&self, part: &str) -> PathBuf {
        self.root.path().join(part)
    }

    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        command.env_clear();
        for key in ["PATH", "PATHEXT", "SystemRoot", "ComSpec"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .env("USERPROFILE", self.path("home"))
            .env("TEMP", self.path("tmp"))
            .env("TMP", self.path("tmp"))
            .env("TMPDIR", self.path("tmp"))
            .env("HOME", self.path("home"))
            .env("XDG_STATE_HOME", self.path("state"))
            .env("XDG_CONFIG_HOME", self.path("config"))
            .env("XDG_DATA_HOME", self.path("data"))
            .env("XDG_CACHE_HOME", self.path("cache"))
            .env("OPENCODE_CONFIG_DIR", self.path("config").join("opencode"))
            .env("OPENCODE_CHANNEL", "local")
            .env("OPENCODE_CLI_NAME", "opencode")
            .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
            .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
            .env("OPENCODE_TS_BIN", self.path(WRAPPER))
            .env("SERVICE_SANDBOX", self.root.path())
            .env("TS_CLI", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake-service.ts"))
            .current_dir(self.path("work"));
        command
    }

    fn run(&self, args: &[&str], env: &[(&str, &str)]) -> Output {
        let mut command = self.command(env!("CARGO_BIN_EXE_opencode-native"));
        command.args(args);
        for (name, value) in env {
            command.env(name, value);
        }
        command.output().unwrap_or_else(|error| panic!("opencode-native {args:?}: {error}"))
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.path("log")).unwrap_or_default()
    }

    fn registration(&self) -> Option<serde_json::Value> {
        let text = std::fs::read_to_string(self.path("state/opencode/service-local.json")).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn config(&self) -> serde_json::Value {
        let text =
            std::fs::read_to_string(self.path("config/opencode/service-local.json")).unwrap_or_else(|_| "{}".into());
        serde_json::from_str(&text).unwrap()
    }

    // Lines of the request log from the service with this pid.
    fn requests(&self, pid: u64) -> Vec<String> {
        let prefix = format!("{pid} ");
        self.log()
            .lines()
            .filter_map(|line| line.strip_prefix(&prefix).map(str::to_owned))
            .filter(|line| line != "GET /api/info")
            .collect()
    }

    fn assert_stopped(&self, owner: &serde_json::Value) {
        #[cfg(unix)]
        {
            assert_eq!(self.requests(pid(owner)), ["SIGTERM"]);
        }
        // Windows terminates the owner by handle. Its registration can remain until the next start.
        #[cfg(windows)]
        {
            assert!(self.requests(pid(owner)).is_empty());
            assert_exited(owner);
            assert_closed(owner);
        }
    }

    // Waits for a second startup attempt a `service start` left to end. A start slower than the pool's spawn delay
    // starts one; it exits once the registered service answers, but one still starting when that service stops binds
    // the port and registers in its place.
    #[cfg(target_os = "linux")]
    fn settle(&self) {
        let Some(registration) = self.registration() else { return };
        let registered = pid(&registration);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
        while self.serving().into_iter().any(|service| service != registered) {
            assert!(std::time::Instant::now() < deadline, "a second startup attempt is still running");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    // The TypeScript service respawns via process.execPath, which npm's Bun resolves to bun.exe even on Linux.
    #[cfg(target_os = "linux")]
    fn serving(&self) -> Vec<u64> {
        let home = format!("HOME={}", self.path("home").display());
        std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let pid = entry.file_name().to_str()?.parse::<u64>().ok()?;
                let comm = std::fs::read_to_string(entry.path().join("comm")).ok()?;
                matches!(comm.trim_end(), "bun" | "bun.exe").then_some(pid)
            })
            .filter(|pid| {
                let environ = std::fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
                environ.split(|byte| *byte == 0).any(|item| item == home.as_bytes())
            })
            .filter(|pid| {
                let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
                let args: Vec<&[u8]> = cmdline.split(|byte| *byte == 0).filter(|arg| !arg.is_empty()).collect();
                args.windows(2).any(|pair| pair[0] == b"serve" && pair[1] == b"--service")
            })
            .collect()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // Pairing leaves a running service. Use its sandbox registration on every platform.
        if self.registration().is_some_and(|info| info["id"].is_string()) {
            let _ = self.command(env!("CARGO_BIN_EXE_opencode-native")).args(["service", "stop"]).output();
        }
    }
}

#[cfg(windows)]
fn assert_exited(owner: &serde_json::Value) {
    let pid = u32::try_from(pid(owner)).unwrap();
    let started = owner["windowsStarted"].as_str().expect("registered Windows start time");
    assert!(!opencode_util::win::process_alive(pid) || opencode_util::win::process_started(pid).unwrap() != started);
}

#[cfg(windows)]
fn assert_closed(owner: &serde_json::Value) {
    let address = owner["url"].as_str().unwrap().strip_prefix("http://").unwrap();
    let error = std::net::TcpStream::connect(address).expect_err("service still accepts connections");
    assert_eq!(error.kind(), std::io::ErrorKind::ConnectionRefused, "{address}: {error}");
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn pid(registration: &serde_json::Value) -> u64 {
    registration["pid"].as_u64().unwrap()
}

#[test]
fn start_status_stop_and_restart() {
    let Some(sandbox) = Sandbox::new() else { return };
    let status = sandbox.run(&["service", "status"], &[]);
    assert_eq!(text(&status.stdout), "stopped\n");

    let start = sandbox.run(&["service", "start"], &[]);
    assert!(start.status.success(), "{}", text(&start.stderr));
    let first = sandbox.registration().unwrap();
    assert_eq!(text(&start.stdout), format!("{}\n", first["url"].as_str().unwrap()));
    // A second start reuses the running service.
    let again = sandbox.run(&["service", "start"], &[]);
    assert_eq!(again.stdout, start.stdout);
    assert_eq!(sandbox.log().matches("serve --service").count(), 1);
    assert_eq!(text(&sandbox.run(&["service", "status"], &[]).stdout), text(&start.stdout));

    // Restart replaces the owner. No explicit terminal shutdown: the daemon stops with its owner.
    let restart = sandbox.run(&["service", "restart"], &[]);
    assert!(restart.status.success(), "{}", text(&restart.stderr));
    let second = sandbox.registration().unwrap();
    assert_ne!(pid(&second), pid(&first));
    assert_eq!(text(&restart.stdout), format!("{}\n", second["url"].as_str().unwrap()));
    sandbox.assert_stopped(&first);

    let stop = sandbox.run(&["service", "stop"], &[]);
    assert!(stop.status.success(), "{}", text(&stop.stderr));
    assert_eq!(text(&stop.stdout), "");
    sandbox.assert_stopped(&second);
    #[cfg(unix)]
    assert!(sandbox.registration().is_none());
    assert_eq!(text(&sandbox.run(&["service", "status"], &[]).stdout), "stopped\n");
}

#[test]
fn invalid_registration_blocks_service_management_without_spawning_or_unlinking() {
    let Some(sandbox) = Sandbox::new() else { return };
    let file = sandbox.path("state/opencode/service-local.json");
    let content = r#"{"url":"http://localhost:1","pid":1234,"windowsStarted":"invalid"}"#;
    std::fs::write(&file, content).unwrap();
    for command in ["status", "start", "stop", "restart"] {
        let result = sandbox.run(&["service", command], &[]);
        assert!(!result.status.success(), "{command}");
        assert!(text(&result.stderr).contains("Invalid service registration"), "{}", text(&result.stderr));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), content);
        assert!(!sandbox.log().contains("serve --service"));
    }
}

#[test]
fn invalid_service_config_is_not_overwritten_while_status_and_stop_still_work() {
    let Some(sandbox) = Sandbox::new() else { return };
    let start = sandbox.run(&["service", "start"], &[]);
    assert!(start.status.success(), "{}", text(&start.stderr));
    let url = text(&start.stdout);
    let registration_before = std::fs::read_to_string(sandbox.path("state/opencode/service-local.json")).unwrap();

    let file = sandbox.path("config").join("opencode").join("service-local.json");
    let raw = "{\"hostname\":\"127.0.0.1\",\"port\":\"4096\",\"password\":\"keep-me\",\"env\":{\"KEEP\":\"1\"}}\n";
    std::fs::write(&file, raw).unwrap();

    for args in [
        &["service", "get"][..],
        &["service", "get", "password"][..],
        &["service", "set", "port", "4097"][..],
        &["service", "set", "remote", "true"][..],
        &["service", "unset", "port"][..],
        &["service", "start"][..],
        &["service", "restart"][..],
    ] {
        let output = sandbox.run(args, &[]);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        let stderr = text(&output.stderr);
        assert!(
            stderr.contains(&format!("ServiceConfig.InvalidError: Invalid service config at {}", file.display())),
            "{args:?}: {stderr}"
        );
        assert!(stderr.contains(r#"["port"]"#), "{args:?}: {stderr}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), raw, "{args:?}");
        assert_eq!(
            std::fs::read_to_string(sandbox.path("state/opencode/service-local.json")).unwrap(),
            registration_before,
            "{args:?}"
        );
    }

    let status = sandbox.run(&["service", "status"], &[]);
    assert!(status.status.success(), "{}", text(&status.stderr));
    assert_eq!(text(&status.stdout), url);

    let stop = sandbox.run(&["service", "stop"], &[]);
    assert!(stop.status.success(), "{}", text(&stop.stderr));
    #[cfg(unix)]
    assert!(sandbox.registration().is_none());
    #[cfg(windows)]
    {
        let owner = serde_json::from_str(&registration_before).unwrap();
        assert_exited(&owner);
        assert_closed(&owner);
    }
    assert_eq!(std::fs::read_to_string(&file).unwrap(), raw);
}

#[test]
fn set_stops_the_service_without_ending_terminals() {
    let Some(sandbox) = Sandbox::new() else { return };
    assert!(sandbox.run(&["service", "start"], &[]).status.success());
    let first = sandbox.registration().unwrap();
    // `set disabled false` does not stop the service.
    assert!(sandbox.run(&["service", "set", "disabled", "false"], &[]).status.success());
    assert!(sandbox.registration().is_some());
    let set = sandbox.run(&["service", "set", "port", "5000"], &[]);
    assert!(set.status.success(), "{}", text(&set.stderr));
    sandbox.assert_stopped(&first);
    #[cfg(unix)]
    assert!(sandbox.registration().is_none());
    assert_eq!(sandbox.config(), serde_json::json!({ "disabled": false, "port": 5000 }));
}

#[test]
fn set_remote_true_runs_the_typescript_command() {
    let Some(sandbox) = Sandbox::new() else { return };
    let set = sandbox.run(&["service", "set", "remote", "true"], &[]);
    assert!(set.status.success(), "{}", text(&set.stderr));
    assert_eq!(sandbox.log(), "service set remote true\n");
    assert_eq!(text(&sandbox.run(&["service", "get", "remote"], &[]).stdout), "true\n");
    // A failure of the TS command is the exit code.
    let failed = sandbox.run(&["service", "set", "remote", "true"], &[("FAIL_TUNNEL", "1")]);
    assert_eq!(failed.status.code(), Some(4));
    assert_eq!(text(&failed.stderr), "tunnel failed\n");
}

#[test]
fn pair_remote_enables_remote_access_and_waits_for_the_tunnel() {
    let Some(sandbox) = Sandbox::new() else { return };
    let pair = sandbox.run(&["pair", "--remote", "--yes"], &[("FAKE_URLS", "https://r0ute.t1.tunnel.test")]);
    assert!(pair.status.success(), "{}", text(&pair.stderr));
    let stdout = text(&pair.stdout);
    // `--yes` still shows the warning, then the tunnel link with its QR code.
    assert!(stdout.contains("This will expose your OpenCode server to the internet."), "{stdout}");
    assert!(stdout.contains("expire in 5 minutes."), "{stdout}");
    assert!(stdout.contains("  https://r0ute.t1.tunnel.test/auth/connect/CODE7\n\n  ██"), "{stdout}");
    assert!(!stdout.contains("127.0.0.1"), "{stdout}");
    assert_eq!(text(&pair.stderr), "");
    assert_eq!(
        // The fake binary's arguments; the service's request lines start with its pid.
        sandbox.log().lines().filter(|line| !line.starts_with(|c: char| c.is_ascii_digit())).collect::<Vec<_>>(),
        ["service set remote true", "serve --service"]
    );
    assert_eq!(sandbox.config(), serde_json::json!({ "remoteAccepted": true, "remote": { "route": "r0ute" } }));
    // Accepted once: a second pair does not ask, and remote access is already on.
    let again = sandbox.run(&["pair", "--remote"], &[("FAKE_URLS", "https://r0ute.t1.tunnel.test")]);
    assert!(again.status.success(), "{}", text(&again.stderr));
    assert!(!text(&again.stdout).contains("This will expose"));
    assert_eq!(sandbox.log().matches("service set remote true").count(), 1);
}

#[test]
fn pair_prints_links_and_the_ssh_hint() {
    let Some(sandbox) = Sandbox::new() else { return };
    let pair = sandbox.run(&["pair"], &[]);
    assert!(pair.status.success(), "{}", text(&pair.stderr));
    let url = sandbox.registration().unwrap()["url"].as_str().unwrap().to_owned();
    let port = url.rsplit(':').next().unwrap();
    assert_eq!(
        text(&pair.stdout),
        format!(
            "\n  Open a link to connect. Links work once and expire in 5 minutes.\n\n  {url}/auth/connect/CODE7\n\n"
        )
    );
    assert!(
        text(&pair.stderr).contains(&format!("  ssh -L {port}:127.0.0.1:{port} <host>\n")),
        "{}",
        text(&pair.stderr)
    );
    let pid = pid(&sandbox.registration().unwrap());
    assert_eq!(sandbox.requests(pid), ["POST /api/pair"]);
}

// Interop with the real TS CLI from source, in the same sandbox: a service TS started is seen, stopped, and
// restarted by Rust, and the other way round. The TS CLI runs with only the sandbox's variables,
// on a free port from its service config. Needs a TS checkout with `node_modules` (`OPENCODE_TS_ROOT`, else this
// repository); without one the test passes with a note.
#[test]
fn interop_with_a_typescript_service() {
    let root = std::env::var_os("OPENCODE_TS_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../..")));
    if !root.join("node_modules").is_dir() || !root.join("packages/cli/src/index.ts").is_file() {
        assert!(
            std::env::var_os("OPENCODE_RS_REQUIRE_TS").is_none(),
            "OPENCODE_RS_REQUIRE_TS is set, but skipped: no TypeScript checkout with node_modules; set OPENCODE_TS_ROOT"
        );
        eprintln!("skipped: no TypeScript checkout with node_modules; set OPENCODE_TS_ROOT");
        return;
    }
    let Some(sandbox) = Sandbox::new() else { return };
    let source = root.join("packages/cli/src/index.ts");
    let port = free_port();
    std::fs::write(sandbox.path("config/opencode/service-local.json"), format!("{{\"port\":{port}}}\n")).unwrap();
    let ts = |args: &[&str]| {
        let output = sandbox.command("bun").arg("--no-env-file").arg(&source).args(args).output().unwrap();
        assert!(output.status.success(), "ts {args:?}: {}", text(&output.stderr));
        text(&output.stdout)
    };

    let rs = |args: &[&str]| {
        let output = sandbox.run(args, &[("TS_CLI", source.to_str().unwrap())]);
        assert!(output.status.success(), "rs {args:?}: {}", text(&output.stderr));
        text(&output.stdout)
    };
    let url = format!("http://127.0.0.1:{port}\n");

    assert_eq!(ts(&["service", "start"]), url);
    // The TypeScript start is the one that may have left a second attempt; now the service is the only one.
    #[cfg(target_os = "linux")]
    sandbox.settle();
    let original = sandbox.registration().unwrap();
    let started = pid(&original);
    assert_eq!(rs(&["service", "status"]), url);
    assert_eq!(rs(&["service", "stop"]), "");
    assert_eq!(ts(&["service", "status"]), "stopped\n");
    #[cfg(windows)]
    {
        assert_exited(&original);
        assert_closed(&original);
    }
    #[cfg(target_os = "linux")]
    assert!(!std::path::Path::new(&format!("/proc/{started}")).exists());
    eprintln!("ts start, rs stop: pid {started} stopped");

    assert_eq!(rs(&["service", "start"]), url);
    let owner = sandbox.registration().unwrap();
    let rust_started = pid(&owner);
    assert_eq!(ts(&["service", "status"]), url);
    assert_eq!(rs(&["service", "restart"]), url);
    let restarted = pid(&sandbox.registration().unwrap());
    assert_ne!(restarted, rust_started);
    #[cfg(windows)]
    assert_exited(&owner);
    assert_eq!(ts(&["service", "status"]), url);
    eprintln!("rs start: pid {rust_started}; rs restart: pid {restarted}; ts status: {}", url.trim());

    let moved = free_port();
    assert_eq!(rs(&["service", "set", "port", &moved.to_string()]), "");
    assert_eq!(ts(&["service", "status"]), "stopped\n");
    assert_eq!(ts(&["service", "get", "port"]), format!("{moved}\n"));
    assert_eq!(ts(&["service", "set", "hostname", "127.0.0.1"]), "");
    assert_eq!(rs(&["service", "get"]), ts(&["service", "get"]));
    assert_eq!(rs(&["service", "get", "password"]), ts(&["service", "get", "password"]));

    assert_eq!(rs(&["service", "start"]), format!("http://127.0.0.1:{moved}\n"));
    assert_eq!(ts(&["service", "stop"]), "");
    assert_eq!(rs(&["service", "status"]), "stopped\n");
    eprintln!("rs set port {moved}, ts get port, rs start there, ts stop: ok");
}

/// A free port on 127.0.0.1 for a service that binds it later, below the kernel's ephemeral range: a port of that range
/// goes to any port-0 listener or outgoing connection on the machine, and may be taken before the service starts.
/// Never one given before in this process.
fn free_port() -> u16 {
    static GIVEN: std::sync::Mutex<Vec<u16>> = std::sync::Mutex::new(Vec::new());
    let range = std::fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range").unwrap_or_default();
    let below = range.split_whitespace().next().and_then(|first| first.parse().ok()).filter(|&first| first > 10_000);
    let below: u16 = below.unwrap_or(32_768);
    loop {
        let random = std::hash::BuildHasher::hash_one(&std::hash::RandomState::new(), 0);
        let port = 10_000 + (random % u64::from(below - 10_000)) as u16;
        let mut given = GIVEN.lock().unwrap();
        if !given.contains(&port) && std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            given.push(port);
            return port;
        }
    }
}

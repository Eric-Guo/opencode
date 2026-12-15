//! Exercise Electron's launch contract against the native executable and the actual TS server.
use std::process::Command;

#[test]
fn desktop_launch_reconnect_handoff_and_quit() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let source = root.join("../../../cli/src/index.ts");
    if !root.join("../../../../node_modules").is_dir()
        || !source.is_file()
        || Command::new("bun").arg("--version").output().is_err()
    {
        assert!(
            std::env::var_os("OPENCODE_RS_REQUIRE_TS").is_none(),
            "OPENCODE_RS_REQUIRE_TS is set, but the TS checkout, dependencies or Bun are missing"
        );
        eprintln!("skipped: desktop interop needs Bun and an installed TS checkout");
        return;
    }
    let temp = opencode_util::temp::tempdir().unwrap();
    let dir = temp.path();
    for sub in ["home", "config", "custom config", "data", "cache", "state", "work", "tmp"] {
        std::fs::create_dir(dir.join(sub)).unwrap();
    }
    let mut test = Command::new("bun");
    test.env_clear();
    for key in ["PATH", "PATHEXT", "SystemRoot", "ComSpec"] {
        if let Some(value) = std::env::var_os(key) {
            test.env(key, value);
        }
    }
    for (key, sub) in [
        ("HOME", "home"),
        ("USERPROFILE", "home"),
        ("XDG_STATE_HOME", "state"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_CACHE_HOME", "cache"),
        ("OPENCODE_CONFIG_DIR", "custom config"),
        ("TMPDIR", "tmp"),
        ("TEMP", "tmp"),
        ("TMP", "tmp"),
    ] {
        test.env(key, dir.join(sub));
    }
    // CI's opencode on PATH can be a release or a different preview. The local native build uses TS source.
    let version = option_env!("OPENCODE_VERSION").unwrap_or("local");
    if version == "local" {
        let wrapper = dir.join(if cfg!(windows) { "opencode.cmd" } else { "opencode" });
        #[cfg(unix)]
        opencode_service::ts_command::write_script(&wrapper, "#!/bin/sh\nexec bun --no-env-file \"$TS_CLI\" \"$@\"\n");
        #[cfg(windows)]
        std::fs::write(&wrapper, "@bun --no-env-file \"%TS_CLI%\" %*\r\n").unwrap();
        test.env("OPENCODE_TS_BIN", wrapper).env("OPENCODE_CHANNEL", "local");
    } else {
        test.env("OPENCODE_TS_BIN", std::env::var_os("OPENCODE_TS_BIN").unwrap_or_else(|| "opencode".into()))
            .env("OPENCODE_CHANNEL", std::env::var_os("OPENCODE_CHANNEL").unwrap_or_else(|| "latest".into()));
    }
    let result = test
        .current_dir(dir.join("work"))
        .env("TS_CLI", source)
        .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        // This helper lives with its Rust test, outside the package tsconfig's script and parity directories.
        .args(["--no-env-file", "--no-install", "--check"])
        .arg(root.join("tests/desktop-service.ts"))
        .args([env!("CARGO_BIN_EXE_opencode-native"), version])
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
}

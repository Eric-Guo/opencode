"""From packages/desktop, check the committed desktop in an isolated workspace."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

if Path.cwd() != Path(__file__).resolve().parents[2] / "packages/desktop":
    raise SystemExit("Run from packages/desktop")

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    desktop = root / "packages/desktop"
    archive = root / "source.tar"
    subprocess.run(["git", "-C", "../..", "archive", "-o", archive, "HEAD", "packages/desktop",
                    "packages/7777-rs"], check=True)
    shutil.unpack_archive(archive, root)
    os.chdir(desktop)
    for feature in ("sigma-step1", "sigma-dev"):
        rejected = subprocess.run(["cargo", "tree", "--locked", "--offline", "-p", "opencode-desktop",
                                   "--features", feature], capture_output=True, text=True)
        expected = f"the package 'opencode-desktop' does not contain this feature: {feature}"
        if not rejected.returncode:
            raise SystemExit(f"opencode-desktop unexpectedly accepted {feature}")
        if expected not in rejected.stderr:
            raise SystemExit(rejected.stderr or f"Missing Cargo diagnostic for {feature}")
        print(rejected.stderr.strip(), flush=True)

    src = desktop / "apps/desktop/src"
    for path in [src / "plugin_host/runtime/prebaked_en.json", desktop / "apps/desktop/assets/web-plugin-records-en.json"]:
        plugins = json.loads(path.read_bytes())["plugins"]
        assert "sigma" not in plugins and "btw" in plugins

    # Expose the real private lookups only in this throwaway copy. Never start the app.
    with (src / "lib.rs").open("a") as lib:
        lib.write("\npub use plugin_host::sources::{builtins, builtin_by_id, builtin_ids, folders, Tier};\n")
    (src / "main.rs").write_text("""
use opencode_desktop::{builtins, builtin_by_id, builtin_ids, folders, Tier};

fn main() {
    let stale = std::env::args().nth(1).is_some();
    assert_eq!(builtin_ids().any(|id| id == "sigma"), stale);
    let all = builtins();
    assert!(!all.iter().any(|p| p.manifest.id == "sigma"));
    assert!(builtin_by_id("sigma").is_none());
    let btw = builtin_by_id("btw").unwrap();
    assert!(btw.origin.dir().is_some());
    assert_eq!(all.iter().filter(|p| p.manifest.id == "btw").count(), 1);
    let user = folders().into_iter().find(|p| p.manifest.id == "sigma").unwrap();
    assert!(user.tier == Tier::User && user.tier.needs_trust() && user.hash.is_some());
    println!("PASS {} bundled, stale index = {stale}, both lookups, debug precedence, user trust", all.len());
}
""")
    home = root / "home"
    external = home / "plugins/sigma"
    shutil.copytree("plugins/btw", external)
    manifest = external / "plugin.toml"
    manifest.write_text(manifest.read_text().replace('id = "btw"', 'id = "sigma"'))
    env = dict(HOME=home, CFFIXED_USER_HOME=home, RUNE_DIRS_ROOT=home, OPENCODE_CONFIG_DIR=home, PATH=os.defpath)
    binary = desktop / "target/dev-fast/opencode-desktop"
    for embed in ("0", "1"):
        subprocess.run(["cargo", "build", "--locked", "--offline", "--profile", "dev-fast",
                        "-p", "opencode-desktop", "--bin", "opencode-desktop"],
                       env=dict(os.environ, CARGO_TARGET_DIR=desktop / "target", OPENCODE_RUNE_EMBED_PLUGINS=embed),
                       check=True)
        if embed == "0":
            subprocess.run([binary], env=env, check=True)
            shutil.copytree(external, "plugins/sigma")
        else:
            # Leave only the stale embedded copy for the final lookup.
            shutil.rmtree("plugins/sigma")
        subprocess.run([binary, "stale"], env=env, check=True)

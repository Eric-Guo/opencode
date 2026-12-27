"""Run from packages/desktop. Link the native host against the exact locked desktop build."""
import json
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).resolve().parent
if Path.cwd() != here.parents[1] / "desktop":
    raise SystemExit("Run from packages/desktop")

# Keep the test target outside the application-only desktop workspace. Use
# Cargo's own artifact paths, never a glob over stale or feature-off libraries.
build = subprocess.run(
    ["cargo", "build", "--locked", "--offline", "--profile", "release-thin",
     "-p", "opencode-desktop", "--lib", "--features", "sigma-charts",
     "--message-format=json-render-diagnostics"],
    check=True, stdout=subprocess.PIPE, text=True,
)
libs = {}
for line in build.stdout.splitlines():
    item = json.loads(line)
    if item["reason"] != "compiler-artifact" or item["profile"]["opt_level"] == "0":
        continue
    for file in item["filenames"]:
        if file.endswith(".rlib"):
            libs[item["target"]["name"]] = Path(file)

args = ["rustc", "--edition=2024", "--test", "-Clto=thin", "-Ccodegen-units=16",
        "-L", f"dependency={libs['session_view'].parent}"]
for name in ("opencode_agent_7777_rs", "opencode_kernel", "opencode_kit", "opencode_ui",
             "rune", "rune_knobs", "rune_kit_core", "serde_json", "session_view"):
    args.extend(["--extern", f"{name.removesuffix('_core')}={libs[name]}"])

with tempfile.TemporaryDirectory() as scratch:
    binary = Path(scratch) / "timeline"
    subprocess.run([*args, here / "timeline.rs", "-o", binary], check=True)
    subprocess.run([binary, "--test-threads=1"], check=True)

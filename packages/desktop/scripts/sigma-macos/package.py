#!/usr/bin/python3
"""Build and ad-hoc sign the Apple Silicon SigmaAgents Rune development app."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
DESKTOP = HERE.parents[1]
PACKAGES = DESKTOP.parent
ELECTRON = PACKAGES / "desktop-electron"
NAME = "SigmaAgents Rune"
BUNDLE = "dev.sigmaagents.rune"
TARGET = DESKTOP / "target"
BEARER = "THAPE_SSO_BEARER_API_KEY"
AES = "SIGMA_AES_128_ECB_KEY"
FILES = ("sigmaagents.jsonc", "agents/7777.md", "agents/cybros-bi.md", "agents/plm-meeting.md", "skills/self-introduction/SKILL.md")


def run(*args, cwd=DESKTOP, capture=False, **extra):
    # Pass the build key only to the Node builder and the bearer only to the verifier.
    env = {key: value for key, value in os.environ.items() if key not in (BEARER, AES, "CARGO_TARGET_DIR")}
    return subprocess.run(
        args, cwd=cwd, env=dict(env, **extra), check=True,
        stdout=subprocess.PIPE if capture else None, text=True,
    ).stdout


def renderer_revisions():
    revisions = {
        "7777": run("git", "rev-parse", "HEAD:packages/7777", capture=True).strip(),
        "plm-meeting": (HERE / "plm-meeting.rev").read_text().strip(),
    }
    for name, revision in revisions.items():
        root = PACKAGES / name
        output = root / "dist-rune"
        if root.resolve() != root or output.is_symlink():
            raise SystemExit(f"Unexpected renderer path for {name}")
        if (run("git", "rev-parse", "HEAD", cwd=root, capture=True).strip() != revision
                or run("git", "status", "--porcelain", "--untracked-files=all", cwd=root, capture=True)):
            raise SystemExit(f"Expected clean pinned {name} checkout")
    return revisions


def build_pair():
    if not os.environ.get(AES):
        raise SystemExit(f"Set {AES} to build the Node service")
    version = datetime.now().strftime("0.0.0-dev-%Y%m%d%H%M")
    build = {"OPENCODE_VERSION": version, "OPENCODE_CHANNEL": "dev"}
    output = TARGET / "sigma-macos" / version
    pair = output / "Resources"
    pair.mkdir(parents=True)
    run("bun", "run", "build:node", "--single", "--skip-install", "--skip-web-ui",
        f"--outdir={output / 'node'}", cwd=PACKAGES / "cli", **build, **{AES: os.environ[AES]})
    run("bun", "run", "cargo", "build", "--locked", "-p", "opencode-cli", "--bin", "opencode-native",
        cwd=PACKAGES / "cli-rs", **build)
    shutil.move(output / "node/cli-node-darwin-arm64/bin/opencode2-node", pair / "opencode-cli")
    shutil.copy2(PACKAGES / "cli-rs/target/debug/opencode-native", pair / "opencode-native")
    print(f"Service pair: {pair}", flush=True)
    run("node", "scripts/pin-sigma.mjs", pair, **{BEARER: os.environ[BEARER]})
    return pair


def meeting_tools(config, dest):
    # Bundle only the Meeting dependencies. The full Electron plugin also activates
    # unrelated integrations. The editor reads its description beside import.meta.url.
    plugins = dest / "plugins"
    plugins.mkdir()
    with tempfile.TemporaryDirectory() as staging:
        root = Path(staging)
        for folder in ("tools", "node_modules"):
            (root / folder).symlink_to((config / folder).resolve(), target_is_directory=True)
        entry = root / "meeting-tools.js"
        shutil.copyfile(HERE / entry.name, entry)
        run("bun", "build", entry, "--target=node", "--format=esm", "--outfile", plugins / entry.name)
    shutil.copyfile(config / "tools/edit_html.txt", plugins / "edit_html.txt")
    skill = Path("skills/plm-transcription-summary")
    for file in ("SKILL.md", "templates/A.html", "templates/B.html", "templates/C.html", "templates/D.html"):
        target = dest / skill / file
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(config / skill / file, target)


def package(app, pair, config, revisions):
    contents = app / "Contents"
    resources = contents / "Resources"
    runtime = resources / "runtime"
    binaries = runtime / "Resources"
    binaries.mkdir(parents=True)
    for name in ("opencode-cli", "opencode-native"):
        shutil.copy2(pair / name, binaries / name)
    manifest = run("node", "scripts/pin-sigma.mjs", "--check", binaries,
                   capture=True, **{BEARER: os.environ[BEARER]})
    version = json.loads(manifest)["VERSION"]
    (resources / "service.json").write_text(manifest)
    for name, folder in (("7777", "sigma-web"), ("plm-meeting", "sigma-meeting")):
        run("bun", "run", "build:rune", cwd=PACKAGES / name)
        shutil.copytree(PACKAGES / name / "dist-rune", resources / folder)
    if renderer_revisions() != revisions:
        raise SystemExit("Renderer inputs changed during packaging")
    run("cargo", "build", "--locked", "-p", "opencode-desktop", "--features", "sigma-step1",
        OPENCODE_RUNE_EMBED_PLUGINS="1",
        OPENCODE_RUNE_SERVICE_FILE="service-eric_dev.json", OPENCODE_RUNE_BUILD_CHANNEL="dev",
        OPENCODE_RUNE_VERSION=version, OPENCODE_RUNE_WINDOW_TITLE=NAME, OPENCODE_RUNE_BUNDLE_ID=BUNDLE)
    shutil.copy2(TARGET / "debug/opencode-desktop", runtime / NAME)
    (contents / "MacOS").mkdir()
    run("/usr/bin/clang", "-Os", HERE / "launch.c", "-o", contents / "MacOS" / NAME)
    shutil.copyfile(HERE / "launch.py", resources / "launch.py")
    shutil.copyfile(ELECTRON / "icons/prod/icon.icns", resources / "icon.icns")
    for filename in FILES:
        dest = (resources if filename == "sigmaagents.jsonc" else resources / "config") / filename
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(config / filename, dest)
    (resources / "config/opencode.json").write_text('{"model":"opencode/gemini-4-neon"}\n')

    meeting_tools(config, resources / "config")

    stamp = version.split("-")[-1]
    info = dict(
        CFBundleIdentifier=BUNDLE, CFBundleName=NAME, CFBundleDisplayName=NAME,
        CFBundleExecutable=NAME, CFBundlePackageType="APPL", CFBundleIconFile="icon.icns",
        CFBundleShortVersionString=json.loads((ELECTRON / "package.json").read_text())["version"],
        CFBundleVersion=stamp[:8] + "." + stamp[8:], LSMinimumSystemVersion="14.0",
        NSMicrophoneUsageDescription="PLM Meeting records audio when you start a recording.",
        NSHighResolutionCapable=True,
        SigmaAgentsRevision=run("git", "rev-parse", "--short", "HEAD", capture=True).strip(),
        SigmaMeetingRevision=revisions["plm-meeting"],
        SigmaSharedRevision=revisions["7777"],
    )
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    run("/usr/bin/codesign", "--force", "--sign", "-", app)
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--pair", type=Path, help="Directory containing the two previously pinned binaries")
    group.add_argument("--build-pair", action="store_true", help="Build both services and update stage.rs pins")
    parser.add_argument("--config", type=Path, default=ELECTRON / "resources/thape-config")
    parser.add_argument("--install", type=Path, nargs="?", const=Path.home() / "Applications",
                        help="Install into DIR (default ~/Applications) instead of target/sigma-macos")
    args = parser.parse_args()
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        parser.error("This development app requires Apple Silicon macOS")
    if not os.environ.get(BEARER):
        parser.error(f"Export {BEARER} for live employee verification")
    for name in FILES:
        if not (args.config / name).is_file():
            parser.error(f"Missing {args.config / name}. Pass --config with the THAPE config checkout.")
    os.umask(0o077)
    revisions = renderer_revisions()
    pair = args.pair or TARGET / "debug/Resources"
    if args.build_pair:
        pair = build_pair()
    if not all((pair / name).is_file() for name in ("opencode-cli", "opencode-native")):
        parser.error("Missing service binaries. Supply --pair DIR or build and repin with --build-pair.")
    dest = (args.install or TARGET / "sigma-macos").resolve()
    dest.mkdir(parents=True, exist_ok=True)
    app = dest / (NAME + ".app")
    with tempfile.TemporaryDirectory(dir=dest) as staging:
        staged = Path(staging) / app.name
        package(staged, pair, args.config, revisions)
        if app.exists():
            if args.install:
                backup = dest / (app.name + ".previous-" + datetime.now().strftime("%Y%m%d%H%M%S"))
                print(f"Previous installation: {backup}")
            else:
                backup = Path(staging) / "previous"
            app.rename(backup)
        staged.rename(app)
    print(f"Verified and packaged {app}")


if __name__ == "__main__":
    main()

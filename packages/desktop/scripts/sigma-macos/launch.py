"""Issue the dev profile grant consumed by Rune's sigma::account::enter."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
import uuid

RESOURCES = Path(__file__).resolve().parent
RUNTIME = RESOURCES / "runtime"
ROOT = (Path.home() / "Library/Application Support/SigmaAgents Rune").resolve()
ACTIVE = ROOT / "active.json"
BEARER = "THAPE_SSO_BEARER_API_KEY"


def environment():
    keys = (
        "HOME", "LANG", "TMPDIR", "USER", "LOGNAME", "__CF_USER_TEXT_ENCODING",
        "NO_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
    )
    return dict(
        {key: os.environ[key] for key in keys if key in os.environ},
        PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        SHELL="/bin/sh",
        NODE_USE_SYSTEM_CA="1",
        NODE_USE_ENV_PROXY="1",
    )


def verify(env, pins):
    cli = RUNTIME / "Resources/opencode-cli"
    digest = hashlib.sha256()
    with cli.open("rb") as binary:
        for block in iter(lambda: binary.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != pins["NODE"]:
        raise ValueError("Unexpected SSO verifier")

    token = os.environ.get(BEARER, "").encode()
    if not token:
        # Finder does not inherit the terminal environment. Ignore shell startup output.
        result = subprocess.run(
            ["/bin/bash", "-lic", 'printf "\\0%s" "$THAPE_SSO_BEARER_API_KEY"'],
            env=env, capture_output=True, timeout=15, check=True,
        )
        token = result.stdout.partition(b"\0")[2]
    if not re.fullmatch(b"[!-~]{1,8192}", token):
        raise ValueError("Missing employee credential")

    reply = subprocess.run(
        ["/bin/sh", "-c", 'export SIGMA_RUNE_CHANNEL=3:$$; exec 3<&0 </dev/null; exec "$1" --sigma-rune-verify',
         "sigma", cli],
        input=b"sigma-rune/1 verify\n" + token + b"\n",
        env=dict(env, SIGMA_RUNE_AUTH="verify"), capture_output=True, timeout=18, check=True,
    )
    identity = json.loads(reply.stdout)
    if identity["status"] != "verified" or not re.fullmatch("[0-9a-f]{64}", identity["subject"]):
        raise ValueError("Employee sign-in failed")
    return identity["subject"], token


def create_grant(subject, version):
    scope = ROOT / subject
    for tree in ("r", "e"):
        for directory in ("home", "data", "config/opencode", "cache", "tmp", "work", "state/opencode"):
            (scope / tree / directory).mkdir(parents=True, exist_ok=True)
    for directory in ("r/roaming", "r/local", "r/rune", "e/custom", "e/defaults", "e/stages", "e/work/7777", "e/work/BI", "e/work/agent-plm-meeting"):
        (scope / directory).mkdir(exist_ok=True)
    for owner in (scope / "r/rune/owner", scope / "e/owner"):
        if not owner.exists():
            owner.write_text(subject)
        if owner.read_text() != subject:
            raise ValueError("Profile owner mismatch")

    # Copy initial defaults only. Preferences and agent edits belong to the account.
    defaults = RESOURCES / "config"
    for source in defaults.rglob("*"):
        dest = scope / "e/custom" / source.relative_to(defaults)
        if source.is_file() and not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)

    endpoint = scope / "endpoint"
    if endpoint.exists():
        origin = endpoint.read_text().splitlines()[1]
    else:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            origin = "http://127.0.0.1:" + str(listener.getsockname()[1])
    return dict(
        scope=str(scope), subject=subject, generation=uuid.uuid4().hex,
        registration="", pid=0, version=version, origin=origin, skill="self-introduction", tool="read",
    )


def admit(env):
    ROOT.mkdir(parents=True, exist_ok=True)
    # Coordinate with Rune's renewal worker. A pending renewal only implies
    # reauthentication once the worker has released the issuer lock.
    fd = os.open(ROOT / "issuer.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return issue(env)


def issue(env):
    pins = json.loads((RESOURCES / "service.json").read_text())
    if (ROOT / "service.binding").exists():
        grant = json.loads(ACTIVE.read_text())
        scope = ROOT / grant["subject"]
        if not re.fullmatch("[0-9a-f]{64}", grant["subject"]) or str(scope) != grant["scope"]:
            raise ValueError("Invalid account scope")
        if grant["version"] != pins["VERSION"]:
            raise ValueError("End the previous account session before upgrading")
        barrier = scope / "renewal.pending"
        if grant["expires"] > time.time():
            # Rune checks the End marker against the issuer pin. A pending
            # sign-out must finish even if a previous renewal was interrupted.
            if (ROOT / "transition.pending").exists() or not barrier.exists():
                return grant, b""
        subject, token = verify(env, pins)
        if subject != grant["subject"]:
            raise ValueError("End the previous account session before switching")
        # If launch fails after publishing the new expiry, the next launch
        # must still reauthenticate instead of reading the old Keychain item.
        if not barrier.exists():
            barrier.touch(mode=0o600, exist_ok=False)
            fd = os.open(scope, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    else:
        subject, token = verify(env, pins)
        grant = create_grant(subject, pins["VERSION"])

    grant["expires"] = int(time.time()) + 86400
    pending = ROOT / ("active-" + uuid.uuid4().hex)
    pending.write_text(json.dumps(grant))
    pending.replace(ACTIVE)
    return grant, token


def launch():
    os.umask(0o077)
    env = environment()
    app = RUNTIME / "SigmaAgents Rune"
    args = sys.argv[1:] if len(sys.argv) == 3 and sys.argv[1] == "--inspect-socket" else []
    try:
        grant, token = admit(env)
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
        # Without an issuer frame the real app displays its locked surface.
        os.execve(app, [app, *args], env)

    if token:
        args.append("--sigma-reauth")
    scope = Path(grant["scope"])
    ui = scope / "r"
    env.update(
        HOME=str(ui / "home"), USERPROFILE=str(ui / "home"),
        APPDATA=str(ui / "roaming"), LOCALAPPDATA=str(ui / "local"),
        TMPDIR=str(ui / "tmp") + "/", RUNE_DIRS_ROOT=str(ui / "rune"),
        XDG_CONFIG_HOME=str(ui / "config"), XDG_DATA_HOME=str(ui / "data"),
        XDG_CACHE_HOME=str(ui / "cache"), XDG_STATE_HOME=str(scope / "e/state"),
        OPENCODE_TEST_HOME=str(ui / "home"), OPENCODE_DISABLE_AUTOUPDATE="1",
        SIGMA_EXPERIMENT_PIPE="thape-v3", SIGMA_TAB_POLICY=str(RESOURCES / "sigmaagents.jsonc"),
    )
    os.chdir(ui / "work")
    reader, writer = os.pipe()
    with os.fdopen(writer, "wb") as pipe:
        pipe.write(json.dumps(grant).encode() + b"\n" + token)
    os.dup2(reader, 0)
    os.close(reader)
    os.execve(app, [
        app, "--sigma-managed", "--tab-layout", "vertical",
        "--sigma-directory", scope / "e/work/7777", *args,
    ], env)


if __name__ == "__main__":
    launch()

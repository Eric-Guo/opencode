# SigmaAgents Rune on Apple Silicon

This development build installs `~/Applications/SigmaAgents Rune.app` alongside Electron. It uses ad-hoc signing, the `sigma-step1` feature, and an isolated managed service. It requires macOS 14 or later, Xcode Command Line Tools (including Clang and system Python 3), Rust, the repository's Bun version, Node 26.15.1, and access to THAPE SSO.

## Prepare a checkout

Run these commands from the repository root. The private configuration is a separate Git checkout. Skip the clone if you already have it. The revision below supplied the verified installation.

```sh
git submodule update --init packages/7777 packages/desktop-tab packages/nexus-runtime
config=packages/desktop-electron/resources/thape-config
git clone "$(git config -f .gitmodules --get submodule.packages/desktop-electron/resources/thape-config.url)" "$config"
git -C "$config" checkout f4923bc0fefdb75f7d0ae4abb00a4a4ef7d8051a
bun install --frozen-lockfile
cd packages/desktop
```

Run all remaining commands from `packages/desktop`. Use `--config DIR` to point the packager at another authorized checkout. It copies only the tab policy, the 7777 and Cybros BI agents, and the self-introduction skill. The initial model is `opencode/gemini-4-neon`. Existing profile preferences are preserved.

## Install with the reviewed binaries

Export `THAPE_SSO_BEARER_API_KEY` through your normal shell credential setup. Never put its value on a command line. The packager expects `opencode-cli` (Node) and `opencode-native` (Rust) in `target/debug/Resources` or in a directory supplied with `--pair DIR`. The binaries are not stored in Git.

```sh
scripts/sigma-macos/package.py --install
open "$HOME/Applications/SigmaAgents Rune.app"
```

The packager checks the staged binaries against the SHA-256 pins in `apps/desktop/src/workspace/servers/sidecar/sigma/stage.rs` before executing either one. It checks arm64 architecture, code signatures, matching versions, and a live employee sign-in. It builds Rune with the matching service registration filename, signs the bundle, and verifies it before replacing an installation. A previous installation is renamed with a timestamped `.previous-` suffix.

Omit `--install` to package under `target/sigma-macos`, or use `--install DIR` for another destination. All copies use the same account profile under the current macOS home directory.

## Build a new service pair

Use this path when the reviewed binaries are unavailable or service code has changed. **End account session** in the old app before changing service versions. Export the authorized build secret `SIGMA_AES_128_ECB_KEY` as well as the employee bearer. The Node build embeds the build key. Keep the binaries and build artifacts private.

```sh
scripts/sigma-macos/package.py --build-pair --install
```

This builds both CLIs from the checkout using one dev version, verifies sign-in, and **updates the tracked pins in `stage.rs`** before compiling Rune. Review that diff and retain the printed `target/sigma-macos/<version>/Resources` directory for future builds with `--pair`. Freshly signed builds can have different hashes even from identical source. The read-only command below verifies a retained pair without changing pins.

```sh
node scripts/pin-sigma.mjs --check /path/to/Resources
```

## Sign in and reconnect

On first launch, the issuer reads the bearer from the launch environment or an interactive Bash login shell for Finder launches. It verifies the employee through the pinned CLI on file descriptor 3, then sends Rune a profile grant and credential through stdin. Rune verifies the identity independently and stores the credential in the user's Keychain after connecting. The managed service and Rune run without the bearer or build secret in their environments.

Select **OpenCode → New conversation** and check that the employee model answers a short prompt. Choose **Exit without signing out**, reopen the app, and check the conversation and a follow-up reply. **End account session** stops the owned service and clears the saved credential. To switch employees, end the current account session before changing the login credential and reopening the app.

After a denied renewal or an expired grant, relaunch with a valid credential for the same employee. Rune verifies the credential and retires the previous managed provider before starting a fresh one. An unverified or externally owned service is never stopped.

Profile state is under `~/Library/Application Support/SigmaAgents Rune`. A locked window means admission failed. Check the login shell credential, network, Keychain access, and matching service version. Keep the profile and its service registration private.

## Develop against an existing local service

From `packages/desktop`, build and launch the OpenCode, 7777 and Cybros BI sidebar against a running `eric_dev` service:

```sh
apps/desktop/scripts/dev.sh --sigma-dev
```

Rune reads the loopback URL and password from the registration at launch and uses them for its normal client connection. The dev build uses your service's existing sessions, agent configuration, and permissions. Click **7777** or **Cybros BI** to open the most recent loaded conversation for that agent. Its **New conversation** button starts a draft with the agent selected. The server must advertise the selected agent in the current location.

The script installs `~/Applications/SigmaAgents Rune Dev.app` and gives it its own window and desktop preferences. Use the same command to relaunch it after the service restarts. The dev build leaves service startup and shutdown to the process that owns it.

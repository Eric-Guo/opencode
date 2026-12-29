# SigmaAgents Lite

For packaged desktop installation and upgrades, see [Normal SigmaAgents release](#normal-sigmaagents-release). The walkthrough below is for isolated development on macOS.

This opt-in development setup uses the full Electron app with Desktop Tab for enrollment. Afterwards either desktop can start the same detached Node service. Lite uses ordinary Rune, the staged PLM GUI plugin and a small Node supervisor. It needs no running Electron, Chromium, service, port argument or token argument.

## Stage one private build

Use this checkout's dev CLI, a matching Desktop Tab build with its 7777 renderer assets, and the normal trusted distribution defaults. Keep the installation outside project directories and separate from account storage. Do not reuse installed profiles, old bearer files, cookies or saved service environments. Use a dedicated macOS login for testing. Anyone able to run arbitrary code as this OS user or modify the staging directory is inside the trust boundary.

From the repository root, with the existing build dependencies, cached SEA inputs, corporate build configuration, Node, Bun, Rust and Xcode command-line tools available, run the following in Bash. Supply the build-time entitlement configuration via the usual trusted build environment. Never put it in the launch commands or the account directory. Use a fresh version per build. The CLI build uses its own normal scratch output in packages/cli.

```bash
set -eu
umask 077
repo=$(pwd -P)
install=$(mktemp -d "$HOME/SigmaBuild.XXXXXXXX")
app="$install/desktop"
mkdir -p "$app/resources"
version="0.0.0-dev-$(date -u +%Y%m%d%H%M%S)"
(
  cd packages/cli
  OPENCODE_CHANNEL=dev OPENCODE_VERSION="$version" \
    bun script/build-node.ts --single --skip-install --skip-web-ui --outdir="$install/cli"
)
cp "$install"/cli/cli-node-darwin-*/bin/opencode2-node "$app/resources/opencode-cli"
(
  cd packages/desktop
  OPENCODE_BROWSER_ENGINE_SOURCE='' OPENCODE_RUNE_SERVICE_FILE=service-eric_dev.json \
    cargo build --locked --offline -p opencode-desktop --bin opencode-desktop
  cp target/debug/opencode-desktop "$install/rune"
)
(
  cd packages/desktop-electron
  cp package.json "$app/"
  ln -s "$PWD/node_modules" "$app/node_modules"
  cp -R resources/icons ../../resources/thape-config "$app/resources/"
  OPENCODE_DESKTOP_EXTENSION=../desktop-tab OPENCODE_CHANNEL=dev OPENCODE_VERSION="$version" \
    bunx --no-install electron-vite build --outDir "$app/out"
)
service="$app/resources/opencode-cli"
codesign --force --sign - "$service"
codesign --force --sign - "$install/rune"
stage="$app/resources/sigma-lite"
node script/stage-sigma-lite.mjs "$stage" "$service" "$install/rune" "$version"
```

Leave all four Rust Sigma features off for this isolated setup. For an optimized build add `--profile release-quick` to Cargo and copy from `target/release-quick`. The staging script builds and ad-hoc signs the macOS Keychain and lock adapter, bundles the shared launcher and records absolute paths and SHA-256 digests. Keep these paths stable. The service version comes from the build. Keep the four staged plugin files together. Rune discovers the plugin through its trusted development directory with only the server-write capability. No global plugin install is needed.

## Enroll once

For each employee make a separate private root. Save the nonsecret paths to the installation, account and working directory for later launches. Use the canonical absolute paths, including for macOS home and Documents. Set `directory` to the folder you want to work in.

```bash
account=$(mktemp -d "$HOME/SigmaAccount.XXXXXXXX")
account=$(cd "$account" && pwd -P)
mkdir -m 700 "$account/cache" "$account/documents"
directory="$account/agent7777"
mkdir -m 700 "$directory"
electron="$repo/packages/desktop-electron/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
nodebin=$(command -v node)
function sigma_desktop() {
  env -i HOME="$account" CFFIXED_USER_HOME="$account" TMPDIR="$account/cache" \
    PATH=/usr/bin:/bin:/usr/sbin:/sbin SHELL=/bin/sh LANG=en_US.UTF-8 \
    OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION=1 OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT=off \
    OPENCODE_DESKTOP_TEST_ROOT="$account" SIGMA_LITE_ROOT="$account" "$electron" "$app"
}
function sigma_lite() {
  env -i HOME="$account" CFFIXED_USER_HOME="$account" TMPDIR="$account/cache" \
    PATH=/usr/bin:/bin:/usr/sbin:/sbin SHELL=/bin/sh LANG=en_US.UTF-8 \
    OPENCODE_DESKTOP_TEST_ROOT="$account" SIGMA_LITE_ROOT="$account" \
    "$nodebin" "$stage/sigma-lite.mjs" "$account" "$@"
}
sigma_desktop
```

Check that home is the account root, Documents is its `documents` directory, and Electron uses its `desktop` and `session` subdirectories. The first launch opens the existing sign-in dialog in a temporary partition before any stored window is restored. Sign in and wait for the workspace to open automatically in the same Electron process. Sign-in creates a Keychain item for this enrollment, a private owner digest and storage scope, an enrollment marker and an automatically selected fixed loopback port. The marker and digest cannot authorize a launch. Never copy them to another root. If the root is bound to another employee, use that employee's own root or create a fresh one.

To verify your account again, open the sign-in dialog in the running Electron desktop. On success the host closes the authenticated windows and shows a separate completion window. **Finish and close** preserves the replacement enrollment. Reopen both desktops to verify against the new enrollment. Clients using the previous one lock even if the completion window is still open. Allow any Keychain prompt to finish. A delayed add must still pass the current grant and pending sign-in checks before it can replace the account.

## Launch and use

Run `sigma_lite "$directory"` for a normal launch. Run `sigma_desktop` to open Electron, first or later. Use separate shells with the same path variables and functions, or background the first command. Only append `--inspect` to the Lite command for private native diagnostics. Never launch Rune directly against managed data.

Select the same folder in both clients. In Lite, choose **Select PLM project**, search, then use the arrow keys and Enter. Escape cancels. Hover for the full name. The saved choice belongs to the OpenCode project, including linked worktrees. A conditional save rejects stale revisions. The catalog uses the service's verified account and distinguishes denial, unavailability and an empty result.

On an assigned new draft the first Send reads the project again even on a healthy event stream. Check the displayed name, especially after a peer edit. Press Send again within ten seconds to confirm. The draft stays in the composer during review. A refresh or invalidation can require another review. Sessions that already have a user message keep their usual Send behavior. The choice grants no access. Only a verified unsaved folder can start without a choice. Failed reads, pending saves, unassigned saved projects and missing plugins block new drafts. The plugin reviews the reserved session and first message together. The managed service checks the project ID, PLM choice, work package and revision inside both the create transaction and the first prompt transaction. A peer edit or removal can therefore refuse a send even after confirmation. Review the updated selection and confirm again with the restored draft. If creation already succeeded, keep that session. The failed-message **Retry** action and composer **Send** both require a current review. Wait for the selection to appear and confirm again. Neither a response still in flight nor a review older than ten seconds authorizes new work. A failed start reuses both IDs. If you removed the first admitted prompt before it appeared, send a fresh message in the same empty session. Review the current assignment again. The new message gets a new ID, including after recovery. A service restart or eviction from the last 128 reviews requires a fresh review for an unadmitted assigned start. A retry of an admitted ID keeps the original admission.

The first user message records the reviewed selection for instruction expansion and work-package attribution. Ordinary follow-ups use the current project. If a steer joins while the model context is being prepared, the last user message actually promoted determines both the project variables and attribution. A directory or a boolean confirmation alone cannot identify a submission.

## Ownership, quit and recovery

* Each launcher checks the trusted stage and verifies current membership against the enrolled employee. The service independently reads the enrollment, checks membership and decrypts the matching Sigma entitlement before opening the scoped database. Every new Full, Lite or managed CLI attachment requires a successful online check by the service, even when it is already running. Simultaneous attachments can share a check in progress. Another window in the same attached desktop follows that host’s lifecycle. Neither desktop reads credentials from a registration.
* A detached contender takes an exclusive macOS lock on the account database's `.owner` file before executing the CLI. The descriptor lives through service cleanup. Each launcher can start at most two contenders. Discovery allows 60 seconds, with a 20-second limit on waiting for an incompatible owner to retire, plus any in-flight verification. The owner uses the standard dev registration at `state/opencode/service-eric_dev.json`. Discovery checks the local user, process, image, lease, listener, accepted socket, version, registration, instance, scope and grant generation. A dead owner's registration can be superseded. A busy port or incompatible live owner blocks launch. Close a duplicate Lite window or resolve the conflict with the known owner. Never delete a live registration, kill an unknown process or switch databases to work around a lock.
* Each desktop owns its own HTTP and event-stream relay. Lite restricts sockets to the supervised Rune process. Electron uses the main process and a transient header added by the host for trusted top-level renderer requests. Neither relay offers WebSocket upgrades. The service password is derived per instance and stays behind the relays. The service checks enrollment every 100 ms. Each verified host holds one private streaming response. The server acknowledges it once, then keeps it silent. Event subscribers and HTTP connection pools have separate lifetimes. Rune receives its verified label through the supervisor pipe and exits on pipe loss.
* Normal macOS Quit closes only that client. The service keeps running by default after the last quit. Turn off **Keep running in the background** in Electron to let it stop once the last ready host has been gone for more than five seconds and no sessions or Jobs are executing. A finite background Code Mode result keeps the owner alive through notification admission and acknowledgement. A child waiting for a report and a parked prompt do not keep the owner alive. An in-flight grant check defers idle retirement. Remote renewal does not count as client presence. Before the first presence, an idle service retires after 30 seconds from startup. There is no automatic relaunch daemon.
* On a used owner, each grant reserves 25 seconds from issuance for startup. This only defers idle shutdown. A timed-out opening releases its connection and keeps the original reservation for retries. Local checks, retries and reconnects never extend it. Expiry leaves the last release time unchanged.
* The service gives each private presence stream a fresh attempt ID. Once the host has received the complete `ready\n` and rechecked its binding, it sends one authenticated `POST /_desktop/presence` for the current generation, attachment and attempt. Acceptance removes just that reservation, so a quick quit gets the ordinary five-second grace. The host allows up to one second for the reply and proceeds immediately if Lite has at most that much time left. A lost request leaves the reservation to expire. Losing the reply after acceptance has no effect. Neither loss forces a healthy host out or triggers another request. Confirmation gives no access, performs no online verification and is independent of Rune’s profile permission.
* If corporate verification is unavailable, a new launch fails and preserves enrollment. Restore connectivity and choose **Retry** in Electron, reopen Lite or rerun the command. An attached local client can keep working. The service keeps its employee and restrictions in memory until withdrawal, sign-out, reset, confirmed rejection or owner shutdown or replacement. It schedules no corporate checks or retries for local use. Every service restart must verify again. A central change may go unnoticed until the next online validation or an authoritative business denial. Project, agent, tool and provider permissions still apply. Network services and third-party credentials can still fail or expire.
* External access has a separate 45-second limit measured from the start of a successful online check. Local checks cannot extend it. Only an enabled tunnel keeps the 30-second online checks and two-second outage retries. Enabling a tunnel requires a fresh check. At expiry the tunnel and external streams close, and pairing links, paired devices and ordinary client passwords lose access. Without a tunnel those clients need another successful online check through a new managed attachment or tunnel enablement after the limit. Retry remote access deliberately. Saved configuration remains subject to enrollment and remote policy on restart. Only the instance can request an attachment or change the tunnel.
* Keep client and service builds matched. The service and launcher require private attachment protocol 2. With an older protocol 2 host, the new service keeps the reservation until expiry. An older protocol 2 service sends no attempt ID, so the new host skips confirmation and the old early-retirement risk remains. The Lite supervisor and Rune separately require version 3 of the private pipe protocol. Incompatible protocol versions refuse attachment even if version strings match. Packaged desktops request idle retirement of an incompatible owner. Development clients and the managed CLI refuse a version mismatch.
* Lite has one 24,000 ms budget from the start of the grant POST. This includes the response, spawn, image loading, readiness, local verification, presence and label preparation. Rune receives the remainder at spawn as one finite fallback across both reads if the supervisor freezes. The supervisor cancels pending work at expiry. Exactly 24,000 ms is expired.
* Rune signals `ready-v3`. After local verification the supervisor sends one JSON string (up to 4,096 UTF-8 bytes). Rune validates the proposed label privately, signals `prepared-v3` and stays behind the profile gate. On that record the supervisor checks the phase, child, cancellation, current verified binding and live presence, then samples the deadline immediately before issuing `open-v3`. This is the sole decision. Only that permission lets Rune publish the label and enter profile startup. The supervisor reports attachment after a successful write and the `attached-v3` receipt. A delayed receipt cannot expire the decision. Delivery failure locks Lite as disconnected.
* Pipe records alternate and end in LF or CRLF. A partial record waits for its remaining bytes. Unexpected or oversized input and pipe loss lock Lite. After the receipt the pipes stay silent. Closing the supervisor pipe retires Rune.
* A rejected sign-in (401), denied membership or entitlement, changed restrictions or a different employee withdraws authority. An action's 403 stays local only after a fresh check of the original binding. Open Electron to sign in again after confirmed rejection. The corporate responses do not reliably distinguish expiry from revocation or identify a network policy restriction. Check with the administrator if access is denied.
* After a crash, reopen either desktop for fresh verification. Only persisted drafts survive. Interrupted claims end as aborted and running child Jobs are cancelled. Pending user prompts and steers remain parked with their IDs and attachments. Inspect the original session. Select **Send** or **Steer** once to retry, or **Remove** to discard. Sending another message leaves parked prompts alone.

## Sign out and cleanup

In the running Electron desktop, open the sign-in dialog and choose **Sign out** (退出登录). This withdraws the active enrollment and pending sign-in rights, including an upgrade in progress. Both clients lock. Wait for the host to confirm sign-out. Closing a window or choosing ordinary Quit gives no such confirmation. After sign-out, use Electron to enroll again before starting Lite.

Use `sigma_lite --logout` with the same account and trusted stage to sign out even when both apps are closed. If deletion fails, a cleanup marker records the remaining Keychain work and cannot authorize startup. Retry `sigma_lite --logout` before signing in again. This command also withdraws any current enrollment. Wait for both clients to close and for the service to release its registration and listener. Verify the scoped processes and the configured port before cleanup. The database, persisted drafts and profile stay private to that OS user for the same employee's next verified login. This workflow adds no database encryption or OS sandbox.

For a disposable setup, log out each enrolled root before removing the old stage. Resolve any Keychain deletion failure using the dedicated **SigmaAgents** item for that enrollment only. Once all owners have exited, remove only the disposable account directories and build directory you created. Leave any installed desktop, service, CLI, credentials and other projects alone.

## Local builds with a disk reserve

Run `bun run disk report` at the repository root for a read-only preview of free space, directory sizes, recent build measurements and stale outputs. Use the launcher for each build you want it to monitor. Existing commands run directly are unchanged.

| Command | Local work | Initial headroom |
| --- | --- | ---: |
| `bun run disk live` | TUI using the elected server | 2 GiB |
| `bun run disk cli` | Host CLI only, without a dependency install or embedded Rune Web, in `packages/cli/.cache/host` | 8 GiB |
| `bun run disk electron` or `bun run disk sigma` | Electron or SigmaAgents development | 8 GiB |
| `bun run disk ai` | Rust AI development build | 20 GiB |
| `bun run disk native` or `bun run disk desktop` | Native CLI build or Rune desktop development | 32 GiB |
| `bun run disk run <command> [args...]` | Other work, for example `bun run disk run bun run dev serve --help` | 32 GiB |
| `bun run disk mac` | On-demand Apple Silicon packaging on clean `eric_dev` | 48 GiB |
| `bun run disk rehearsal [--probe]` | Disposable Windows CI rehearsal in OrbStack | 64 GiB |

The launcher requires **30 GiB free plus the larger of the initial estimate and the highest measured growth for that command**. The estimates include temporary downloads and scratch files. Each measurement uses the checkout volume, so other disk activity counts too. The launcher samples every half second and stops the command's process group at the reserve. Bursts of writes and unrelated processes can still take the volume below 30 GiB. No background job runs between builds.

Only under space pressure on macOS, the launcher checks for active builds and open files and reclaims groups unused for 14 days, oldest first within each row below. It rechecks actual free space after each group. If space is still short it reports the deficit and skips the build. If a running build reaches the reserve, cleanup waits for the command to exit. Retry the command manually.

1. Turbo cache entries identified by hash in `.turbo/cache`.
2. Windows `x86_64-pc-windows-msvc` outputs for the native CLI (`release`) and Rune (`release-thin`).
3. Rust `target/debug/incremental` directories in `packages/cli-rs` and `packages/ai-rs`.

The launcher skips tracked files, symlinks and nested repositories. It leaves installed apps, final packages, dependencies, other caches and the ignored Meeting and Nexus UI worktrees alone. See `.cache/disk/cleanup.jsonl` for removals and measured space changes.

## Windows packaging in GitLab

The Linux x64 job uses the same wrapper as the Mac. Check the product version and dev build ID with `bash script/build-sigma-desktop.sh --version`. The product version comes from the Electron manifest. Each build generates one dev ID for both passes, including the service, native CLI, Electron, Lite and update metadata. Supply `SIGMA_AES_128_ECB_KEY` through the trusted build environment. Never put its value in a command, CI file or artifact.

Run `bun run disk rehearsal --probe` to check Linux amd64, available space and a small NSIS build that writes its uninstaller with 32-bit Wine in the GitLab image. The full `bun run disk rehearsal` starts with that probe, then uses a shallow snapshot of HEAD, the pinned source revisions and local packaging script edits. On Apple Silicon the container runs the Linux ARM64 build of Zig 0.17.1 because Rosetta fails to run Zig's generated x64 helper. The output still targets Windows x64. The rehearsal does not mount the live checkout. It removes its temporary checkout, container and newly pulled image on exit. Existing Docker data stays in place. If the Wine probe fails under emulation, use the remote x64 runner to verify the installer.

On the `disk-builds` branch, `build-rehearsal` runs the same packaging steps alongside checks. The other jobs still run. Tag pipelines retain the normal stage order.

On Linux, Rune and standalone Ghostty share a temporary Zig package cache. The job uses curl to download dependencies before compiling, then verifies each package against Ghostty’s pinned Zig hash. When updating Ghostty, check the Windows dependency list in `.gitlab/ghostty-packages.mjs` and confirm both terminal builds work offline with the populated cache.

Download the four seven-day artifacts from a branch pipeline for verification. The job checks `SigmaAgents-win-x64.exe` against the size, SHA-512, filename and build ID in `latest.yml`, and includes its blockmap and `builder-debug.yml`. Only tags publish. Before releasing, verify a clean Windows installation and all three shortcuts, then exercise an upgrade from the current release and between two distinct dev IDs on a test feed. The updater's prerelease settings can affect discovery. Keep the previous installer until those checks pass.

## Normal SigmaAgents release

Use `eric_dev`, the normal approved build environment and the existing dev channel. Start with clean checkouts. The build records all resolved source revisions and trees in `dist/desktop/SigmaAgents-inputs-<build version>.json` and compares them before each pack. Cargo’s untracked `.cargo-ok` completion marker is reported and permitted. The preflight exercises equal-time Meeting recovery across two controllers and verifies managed and standalone Nexus discovery. Load the normal CLI entitlement build environment without putting secrets on the command line.

On Apple Silicon, use Xcode Command Line Tools, Homebrew Zig **0.17.1**, Node, Bun and the Rust toolchain from `packages/desktop/rust-toolchain.toml`. Run `rustup toolchain install` from `packages/desktop`. Install the workspace dependencies from the repository root. For Windows include target binaries with `bun install --os='*' --cpu='*'`, install Homebrew LLVM and cargo-xwin 0.25.0, then run `rustup target add x86_64-pc-windows-msvc` and `cargo xwin cache xwin` from `packages/desktop`.

### Selecting the native Lite experience

From the repository root, give the target first. Supply `--lite-combined` once after it for Sidebar B, native 7777 charts and the matching PLM workspace header. Omission is ordinary Lite, also the rollback command. `both` still selects Windows followed by Mac with one dev ID. Windows goes first because the packer clears the Electron output directory on each pass. Version queries accept no other arguments.

```bash
bash script/build-sigma-desktop.sh --version
bash script/build-sigma-desktop.sh darwin-arm64
bash script/build-sigma-desktop.sh darwin-arm64 --lite-combined
bash script/build-sigma-desktop.sh windows-x64
bash script/build-sigma-desktop.sh windows-x64 --lite-combined
bash script/build-sigma-desktop.sh both
bash script/build-sigma-desktop.sh both --lite-combined
```

Use the normal production branch and signing workflow. The wrapper and Electron packaging hook must be deployed together. The hook calls `script/build-sigma-lite.mjs` from the desktop workspace with the existing locked release-thin arguments. The wrapper scopes its build directory to the pack process and discards inherited selections. The individual Cargo features remain available in development. The retired Mac debug client was never enabled in these packages. See [historical recovery](../packages/desktop/docs/sigma-macos.md).

The build records the selected target, version and variant in a fresh `dist/desktop/lite-*` directory. `cargo.json` records the actual compiler feature sets and unstamped payload hashes. Windows requests both features through `opencode-desktop-library`, keeping the thin executable unchanged. Staging requires those bytes, stamps the distribution copy and applies the reviewed patch to private stock PLM input only for combined. `stamped.json` and `staged.json` record the intermediate and packaged bytes separately from the runtime receipt. Keep these build records outside the app. Neither the ordinary runtime receipt nor a default workspace metadata query identifies the requested selection.

To check a local output again, take the target, version and expected selection (`ordinary` or `combined`) from the build request. Set `evidence` to this target's build directory and `stage` to the packaged `sigma-lite` directory. Compare before any additional distribution signing.

```bash
node script/stage-sigma-lite.mjs --verify "$stage" "$version"
node script/sigma-lite/verify.mjs "$evidence" "$target" "$version" "$selection" "$stage"
```

### Windows x64 product version

For a paired one-click, per-user NSIS release from a clean, pinned `eric_dev` checkout, run one of these commands. The order of the two flags is interchangeable.

```bash
bash script/build-sigma-desktop.sh windows-x64 --lite-combined --release
bash script/build-sigma-desktop.sh windows-x64 --release
```

The first selects combined Lite, the second ordinary Lite. Choose one variant per version. The Electron and parent manifests must agree on a stable numeric `MAJOR.MINOR.PATCH` that fits the Windows version fields. Full, Lite, the bundled service and CLI use that version at build time. The dev channel, `ai.opencode.desktop`, `service-eric_dev.json` and the generic dev feed on channel `latest` stay unchanged. Omit `--release` to resume timestamped dev packaging with the same Lite selection. Mac, `both` and the standalone version query do not accept this flag.

Keep the verified `SigmaAgents-win-x64-<version>.exe`, its `.exe.blockmap` and `latest.yml` together in `dist/desktop/release/windows-x64/<version>/`. The wrapper refuses an existing version directory. It checks the installed updater configuration, SHA-512, size, date, paths and regenerated blockmap before exposing the directory. Keep build evidence separate. Never distribute different bytes under one version. Any later signing that changes the installer requires fresh metadata, a new blockmap and verification before distribution.

For release receipt checks on trusted output, use the pinned manifest and a scoped build environment. On a signing host, run the same check with `--finalize` after signing nested components, then verify again.

```bash
(
  export OPENCODE_CHANNEL=dev OPENCODE_TARGET=windows-x64 SIGMA_WINDOWS_RELEASE=1
  OPENCODE_VERSION=$(node -p "require('./packages/desktop-electron/package.json').version")
  export OPENCODE_VERSION
  node script/stage-sigma-lite.mjs --verify "$stage" "$OPENCODE_VERSION"
)
```

Packaging does not publish or prove Windows upgrades. The updater permits downgrades. Test older manifests on a private feed before deployment.

### Private review on Apple Silicon

For the reviewed integration only, use a clean linked `rune-phase3ab1` worktree (mode 700) descended from `b7deb40fbb404bc8e263c626150010b8a553f7b5` with the separately committed `lite-packaging` host at `packages/desktop-electron`. The candidate script checks the exact host commit. Keep the original gitlink in the parent index. The one expected worktree difference is checked explicitly. Use the same approved environment, locked dependencies including target binaries, independent Meeting and Nexus UI checkouts and normal source checks as above. Use new output directories throughout. The private entry point refuses pre-existing packaging outputs and prints a fresh path under `artifacts/` for each invocation.

```bash
bash script/build-sigma-candidate.sh darwin-arm64
bash script/build-sigma-candidate.sh darwin-arm64 --lite-combined
bash script/build-sigma-candidate.sh darwin-arm64
bash script/build-sigma-candidate.sh windows-x64
bash script/build-sigma-candidate.sh windows-x64 --lite-combined
bash script/build-sigma-candidate.sh windows-x64
```

The resulting Mac app is under `electron/mac-arm64/SigmaAgents.app`. Windows places its unpacked directory and installer under `desktop/`. These are private dev candidates. For rollback use the entire fresh ordinary package, including its matching service and four stock files. Do not swap components, edit a sealed app or run managed launchers during offline review.

### Normal release outputs

`script/sigma-zig.sh` requires `$(brew --prefix zig)/bin/zig` at 0.17.1 and separates the Ghostty cache by Zig version. For Windows it verifies the source against the workspace pin and supplies the Windows SDK to Wuffs in a cached copy keyed by the source pin, SDK paths and setup script. The desktop packer builds Rune automatically.

* Windows without `--release` produces `dist/desktop/SigmaAgents-win-x64-<dev version>.exe`. The helper adds the standalone Ghostty terminal to `dist/desktop/app/resources/ghostty`. The second pack uses a fresh temporary copy after comparing the executables, Electron code, Lite component hashes and Ghostty files.
* macOS produces `packages/desktop-electron/dist/mac-arm64/SigmaAgents.app` using `bun run pack --app-only`. The helper verifies the arm64 executables, component hashes and local signature. It skips the tar archive.

For macOS arm64 and Windows x64, the first build compiles the native CLI and Rune with fixed-width placeholders for the dev build ID and native CLI commit. Subsequent TypeScript-only builds reuse Cargo’s normal target directories. The packer fills the current values in the bundle copies before signing and generating the Lite receipt. Run the packaged executables to check their versions. The files under Cargo’s target directories still contain placeholders. Windows keeps the thin launcher unchanged and stamps the Rune DLL’s runtime version and both Windows version strings. Dev IDs outside the standard 12-digit timestamp format use the ordinary compile-time version.

The packer stages a matched Node runtime, service, credential adapter, native Rune and PLM GUI plugin. Electron owns updates. Rune's local build setting disables separate downloads. Keep the default standalone CLI assets. On a signing host, sign nested code first. From the repository root run `node script/stage-sigma-lite.mjs --finalize "$resources/sigma-lite" "$OPENCODE_VERSION"` on the trusted output after any nested signature changes. Run the same command with `--verify` before sealing the outer bundle and after extraction. Repack the sealed app and sign the installer or complete Mac notarization through the normal release process. A receipt checks consistency. Distribution still requires the normal platform trust checks.

Both desktops show the release from `packages/desktop-electron/package.json` in About. The updater, service handshake, diagnostics and receipts keep the timestamped dev version. The packer names the shared service `sigmaagents-v<release>-arm64` on Mac and `sigmaagents-v<release>-x64.exe` on Windows. Both clients run it from `~/Library/Application Support/ai.opencode.desktop/cli` on Mac or `%APPDATA%\ai.opencode.desktop\cli` on Windows. The credential helper runs from the adjacent `cli/sigma-lite` directory when serving. The package retains the originals for verification, repair and embedded web assets. On cold startup either client can stage the pair. Both check SHA-256 against the package receipt before reuse, including when two dev builds share a release name. An upgrade waits for the previous service to retire before replacing its files. The supervised Mac executable is `sigma-lite/SigmaAgents Lite`.

### Switch test accounts on the same OS user

Save work and quit both desktops. To test a different employee, run the packaged Lite launcher with `--reset-account`. This applies to both desktops. On Windows, run PowerShell from the installation folder.

```powershell
& '.\SigmaAgents Lite.cmd' --reset-account
$LASTEXITCODE
```

On macOS use the installed bundle.

```sh
"$HOME/Applications/SigmaAgents.app/Contents/Resources/SigmaAgents Lite.command" --reset-account
```

Wait for exit code 0. Reset withdraws the current enrollment, removes its credential, waits for the managed service to exit and prepares a new sign-in. If cleanup fails, close both apps and retry reset. The command does not sign in or edit the environment or vault. Before reopening, replace the old `THAPE_SSO_BEARER_API_KEY` in the launch environment (including the macOS login shell) or clear it and sign in through the full desktop. Leaving it in place will import the same employee again.

Ordinary `--logout` keeps the employee binding and suppresses unattended import. A reset clears the sign-in so another employee can enroll. It preserves each employee’s projects, sessions, drafts, and Lite state. For example, after A → B → A → B, both employees return to their own workspace. The full app may restart once after verification to select the saved profile.

The original employee continues using the original desktop profile and standalone CLI history. Both clients keep current enrollment and service logs under `accounts/active/managed`. Other employees have separate workspaces under `accounts/<uuid>`, with service home and history in `managed/home` inside that workspace. The credential directory rotates on reset. Workspace directories stay in place.

When a previous version saved several profiles for one employee, sign-in chooses the matching workspace with the newest owner record. Older copies remain separate. The same OS user can still access files from other profiles. Use separate OS accounts for security isolation.

### Launch the packaged desktops

For a local Apple Silicon install, copy the complete `SigmaAgents.app` bundle to the usual supported location.

Use **SigmaAgents** to sign in. On Windows, choose **☰ → Help → Open SigmaAgents Lite** in the full desktop or **☰ → Help → Open SigmaAgents** in Lite. Both commands stay available while the other app is running and restore its window from the same installation, including when hidden or minimized. If the other app is closed, the command starts it. You can also start Lite from the Windows Start menu or the adjacent `SigmaAgents Lite.cmd`.

On macOS choose **SigmaAgents → Open SigmaAgents Lite**. If Lite is already running from this bundle, the same menu item brings its window forward, even if you started Lite independently or restarted Electron. In Lite, choose **Open SigmaAgents** just below About in the application menu to open or activate the full desktop from the same bundle. When the full desktop is closed, use `SigmaAgents.app/Contents/Resources/SigmaAgents Lite.command` or a Finder alias to it.

On Windows and macOS, either desktop can start first with `THAPE_SSO_BEARER_API_KEY` in the launch environment. macOS also checks the login shell. For a new profile, Lite runs the bundled Electron account host just for enrollment. The host verifies the employee and entitlement before saving the credential in macOS Keychain or Windows Credential Manager. Existing enrollments, legacy migrations and explicit sign-out take precedence. If the key is missing or rejected, sign in through SigmaAgents.

Lite can run independently after enrollment. If Lite alone is unavailable, open the full desktop. The launcher accepts `--logout` for credential cleanup.

Before upgrading, close both desktops and let active work finish. Stop any standalone OpenCode service using the same database through its normal controls. Preserve a complete previous release and a consistent offline data backup.

### Continuing a th2.6.7 sign-in

Open the full desktop first. A packaged installation can continue a private sign-in saved by the previous desktop in the same OS profile. It checks the prior CLI layout and drafts database and ignores inherited sign-in variables. These files identify a candidate only. The dev channel has no signed release or device history that can distinguish every restored copy. Do not import an old sign-in file, restore credential markers or copy credentials between profiles.

Electron verifies the employee online. A separate invocation of the receipt-checked service checks current membership and the encrypted Sigma entitlement before enrollment. The identities and any existing owner must agree. The login travels over a private process pipe. Neither a password request nor an offline grant is part of continuation. Availability outside the office depends on corporate policy for both checks.

If verification or credential storage is unavailable, restore access and choose **Retry**. Incomplete writes are reclaimed on the next Electron launch. Publication uses the same single-use pending right as interactive sign-in. Once published, the desktop closes the old entry point and removes the previous login file. A published enrollment is checked again before the workspace opens. Start Lite after that first enrollment.

Explicit sign-out also closes the old entry point, even before first enrollment. Keep the managed profile across reinstalls. Its `legacy-closed` marker prevents unattended import if a rollback creates a new legacy file. An older desktop may require its own sign-in. Close that desktop and its service before upgrading again. If both logins coexist, Electron checks the managed credential and its entitlement before removing the previous login. A verified managed login can outlive an expired legacy login. Only a different, newer login that passes both checks for the bound employee can replace an expired managed credential. Denial and account changes cannot trigger that replacement. Unrecognized incomplete metadata stays locked. Resolve any mismatch with the original account. No sign-in is exported back to an older version. A full rollback of OS and profile state can also roll back local sign-out records. Only corporate revocation can invalidate every copy of a bearer.

### Shared data and diagnostics

For the original employee, packaged Electron and Lite open the OS user's existing `~/.local/share/opencode/opencode-eric_dev.db` in place (on Windows, under `%USERPROFILE%\.local\share\opencode`). They use `~/agent7777` as the default 7777 directory. History is shared within the OS account. The desktop keeps its original `ai.opencode.desktop` settings and browser storage. The private `managed` directory still holds the enrollment, service registration and configuration. Corporate sign-in, attachment checks, project authorization and Sign out still apply. The launcher does not import another employee's credentials.

This applies on the first launch after upgrade, including existing enrollments marked isolated. There is no database copy or merge. Sessions created only in a previous `managed/data/opencode/lite-*.db` and drafts in a separate workspace remain there and are not shown. Use a single service at a time. Both desktops share the managed service. To use a separate CLI server on this database, first turn off **Keep running in the background**, close both desktops and allow the service to retire. Stop older CLI services before opening either desktop. Older binaries cannot detect the new reservation. Never remove lock files to force a second owner.

For a sign-in failure, inspect `managed/sign-in.log` under `ai.opencode.desktop`. It records UTC timestamps, fixed stage names, HTTP status codes and limited verification diagnostics. The stage before `failed` distinguishes corporate sign-in, employee lookup, legacy ownership, configuration, credential storage and publication. `enrolled` confirms publication. `legacy-service-active` means another service must retire first. `shared-history` identifies normal history selection and `attached` confirms Electron connected. After a new enrollment, Electron connects automatically and opens the workspace once verification succeeds. Existing valid enrollments need no new login.

After `attached`, a broken stream or request leaves other requests and drafts in place. During an attachment recheck, new requests and pending response headers wait for confirmation of the same owner, registration, enrollment and generation. It retries local proof a bounded number of times. A later operation can trigger another check. Event subscribers reconnect and resync normally. Inspect the conversation before retrying an action whose response was lost. The relay never resends it.

An open connection cannot establish responsiveness. A stalled host can leave cached content visible, including while logout is pending. Its relay cannot process new calls while blocked. A stalled service can leave requests waiting. A supervisor that dies closes the pipe. Confirmed identity loss locks the affected host. Check `desktop-locked` in `managed/sign-in.log` or the launch PID in `managed/lite.log` for a binding, owner, generation or denial failure. Reopen with matching components and a verified account.

To roll back, sign out, confirm retirement, then restore the complete previous application with compatible data. Authenticate again. Never restore credentials, grants or service registrations from backup. Earlier scoped builds use their own databases and may show different history. Preserve any newer writes separately before restoring an offline backup.

### Ghostty in the Windows installer

The Start menu keeps **SigmaAgents Lite** and adds **SigmaAgents → Ghostty**. The folder avoids replacing a separately installed Ghostty shortcut. The terminal starts in the user's home directory, independently of SigmaAgents sign-in and the Node service. Close Ghostty before updating or uninstalling SigmaAgents.

The Mac build helper compiles the [community Win32 frontend](https://github.com/phalladar/ghostty-windows/tree/c975f493814fbecee378316c50d600ff98e9312f) against [Ghostty 1.4.0](https://github.com/ghostty-org/ghostty/tree/83fb95624b0439ee660c2679b43b38c8b63769cd) with Homebrew Zig 0.17.1 and the existing xwin SDK. This is a downstream Windows build. Rune still links its own terminal library. The first build downloads checksum-pinned sources and Microsoft's ConPTY package into `$XDG_CACHE_HOME/sigmaagents/ghostty-win32` (default `~/.cache/sigmaagents/ghostty-win32`). The build checks the combined source before substituting SDK paths. When changing pins, review the Win32 changes and the Zig compatibility patch together.

Check `resources/ghostty/ghostty-build.json` against the extracted installer after packaging. It records the source revisions, compiler and SHA-256 of each file. On Windows 11 x64 with OpenGL 4.3, check all three shortcuts, open a PowerShell tab, type and resize, then verify that uninstall removes the bundled shortcuts and leaves any standalone installation alone.

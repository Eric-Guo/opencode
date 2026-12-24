# SigmaAgents Lite on macOS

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
  cp -R resources/icons resources/thape-config "$app/resources/"
  OPENCODE_DESKTOP_EXTENSION=../desktop-tab OPENCODE_CHANNEL=dev OPENCODE_VERSION="$version" \
    bunx --no-install electron-vite build --outDir "$app/out"
)
service="$app/resources/opencode-cli"
codesign --force --sign - "$service"
codesign --force --sign - "$install/rune"
stage="$app/resources/sigma-lite"
node script/stage-sigma-lite.mjs "$stage" "$service" "$install/rune" "$version"
```

Leave both Rust Sigma features off. For an optimized build add `--profile release-quick` to Cargo and copy from `target/release-quick`. The staging script builds and ad-hoc signs the macOS Keychain and lock adapter, bundles the shared launcher and records absolute paths and SHA-256 digests. Keep these paths stable. The service version comes from the build. Keep the four staged plugin files together. Rune discovers the plugin through its trusted development directory with only the server-write capability. No global plugin install is needed.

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

Check that home is the account root, Documents is its `documents` directory, and Electron uses its `desktop` and `session` subdirectories. The first launch opens the existing sign-in dialog in a temporary partition before any stored window is restored. Sign in, choose **Finish and close** (完成并关闭), then reopen either desktop. Sign-in creates a Keychain item for this enrollment, a private owner digest and storage scope, an enrollment marker and an automatically selected fixed loopback port. The marker and digest cannot authorize a launch. Never copy them to another root. If the root is bound to another employee, use that employee's own root or create a fresh one.

To verify your account again, open the sign-in dialog in the running Electron desktop. On success the host closes the authenticated windows and shows a separate completion window. **Finish and close** preserves the new enrollment, just as on first sign-in. Reopen both desktops to verify against the new enrollment. Clients using the previous one lock even if the completion window is still open. Allow any Keychain prompt to finish. A delayed add must still pass the current grant and pending sign-in checks before it can replace the account.

## Launch and use

Run `sigma_lite "$directory"` for a normal launch. Run `sigma_desktop` to open Electron, first or later. Use separate shells with the same path variables and functions, or background the first command. Only append `--inspect` to the Lite command for private native diagnostics. Never launch Rune directly against managed data.

Select the same folder in both clients. In Lite, choose **Select PLM project**, search, then use the arrow keys and Enter. Escape cancels. Hover for the full name. The saved choice belongs to the OpenCode project, including linked worktrees. A conditional save rejects stale revisions. The catalog uses the service's verified account and distinguishes denial, unavailability and an empty result.

On an assigned new draft the first Send reads the project again even on a healthy event stream. Check the displayed name, especially after a peer edit. Press Send again within ten seconds to confirm. The draft stays in the composer during review. A refresh or invalidation can require another review. Sessions that already have a user message keep their usual Send behavior. The choice grants no access. Only a verified unsaved folder can start without a choice. Failed reads, pending saves, unassigned saved projects and missing plugins block new drafts. The plugin reviews the reserved session and first message together. The managed service checks the project ID, PLM choice, work package and revision inside both the create transaction and the first prompt transaction. A peer edit or removal can therefore refuse a send even after confirmation. Review the updated selection and confirm again with the restored draft. If creation already succeeded, keep that session. The failed-message **Retry** action and composer **Send** both require a current review. Wait for the selection to appear and confirm again. Neither a response still in flight nor a review older than ten seconds authorizes new work. A failed start reuses both IDs. If you removed the first admitted prompt before it appeared, send a fresh message in the same empty session. Review the current assignment again. The new message gets a new ID, including after recovery. A service restart or eviction from the last 128 reviews requires a fresh review for an unadmitted assigned start. A retry of an admitted ID keeps the original admission.

The first user message records the reviewed selection for instruction expansion and work-package attribution. Ordinary follow-ups use the current project. If a steer joins while the model context is being prepared, the last user message actually promoted determines both the project variables and attribution. A directory or a boolean confirmation alone cannot identify a submission.

## Ownership, quit and recovery

* Each launcher checks the trusted stage and verifies current membership against the enrolled employee. The service independently reads the enrollment, checks membership and decrypts the matching Sigma entitlement before opening the scoped database. Every attach requires a current service check. Neither desktop reads credentials from a registration.
* A detached contender takes an exclusive macOS lock on the account database's `.owner` file before executing the CLI. The descriptor lives through service cleanup. Contenders use at most two starts each and poll for up to 20 seconds plus any in-flight verification. The owner uses the standard dev registration at `state/opencode/service-eric_dev.json`. Discovery checks the local user, process, image, lease, listener, accepted socket, version, registration, instance, scope and grant generation. A dead owner's registration can be superseded. A busy port or incompatible live owner blocks launch. Close a duplicate Lite window or resolve the conflict with the known owner. Never delete a live registration, kill an unknown process or switch databases to work around a lock.
* Each desktop owns its own HTTP and event-stream relay. Lite restricts sockets to the supervised Rune process. Electron uses the main process and a transient header added by the host for trusted top-level renderer requests. Neither relay offers WebSocket upgrades. The service password is derived per instance and stays behind the relays. The service checks withdrawal every 100 ms and renews every 30 seconds against a 45-second deadline. Clients poll every 250 ms with a 900 ms read timeout and a maximum 1.5-second validity window. Rune must receive a fresh deadline before restore.
* Normal macOS Quit closes only that client. The service keeps running by default after the last quit. Turn off **Keep running in the background** in Electron to let it stop once client heartbeats have been absent for five seconds and no sessions or Jobs are executing. A finite background Code Mode result keeps the owner alive through notification admission and acknowledgement. A child waiting for a report and a parked prompt do not keep the owner alive. An in-flight grant check defers idle retirement. While Lite waits up to 15 seconds for Rune to start, it refreshes presence on a previously used owner every two seconds. Losing the launcher stops those updates. Rune still needs fresh verification before opening its profile. Periodic renewal alone does not count as client presence. A service that never receives a ready client retires when idle after 30 seconds. There is no automatic relaunch daemon.
* Lite lock exits with status 78. For a temporary initial verification outage restore connectivity and reopen. For missing, expired or rejected credentials, reopen Electron to sign in. If access to the Keychain item is unavailable, restore Keychain access or explicitly log out and enroll again. A 401 retires the enrollment. A 403 stays local to the action only after a fresh check of the original binding. Terminal loss closes both clients and retires the service. A late check cannot restore a withdrawn generation.
* After a crash, reopen either desktop for fresh verification. Only persisted drafts survive. Interrupted claims end as aborted and running child Jobs are cancelled. Pending user prompts and steers remain parked with their IDs and attachments. Inspect the original session. Select **Send** or **Steer** once to retry, or **Remove** to discard. Sending another message leaves parked prompts alone.

## Sign out and cleanup

In the running Electron desktop, open the sign-in dialog and choose **Sign out** (退出登录). This withdraws the active enrollment and pending sign-in rights. Both clients lock. Wait for the host to confirm sign-out. Closing a window or choosing ordinary Quit gives no such confirmation. After sign-out, use Electron to enroll again before starting Lite.

Use `sigma_lite --logout` with the same account and trusted stage to sign out even when both apps are closed. If deletion fails, a cleanup marker records the remaining Keychain work and cannot authorize startup. Retry `sigma_lite --logout` before signing in again. This command also withdraws any current enrollment. Wait for both clients to close and for the service to release its registration and listener. Verify the scoped processes and the configured port before cleanup. The database, persisted drafts and profile stay private to that OS user for the same employee's next verified login. This workflow adds no database encryption or OS sandbox.

For a disposable setup, log out each enrolled root before removing the old stage. Resolve any Keychain deletion failure using the dedicated **SigmaAgents Lite dev** item for that enrollment only. Once all owners have exited, remove only the disposable account directories and build directory you created. Leave any installed desktop, service, CLI, credentials and other projects alone.

## Private desktop images

Use a new private staging directory for each target and version on the Mac. Keep controls, employee data and credentials out of this directory. Use the normal dev Node builder on eric_dev, the same version of opencode-native and the standard native Rune build with both Sigma features disabled. The Windows thin executable needs its matching library. Preserve the pinned toolchain, SDK and native dependency receipts with the build. Only the Node builder needs the approved Sigma build environment.

1. Export `OPENCODE_SIGMA_QA_STAGE` as the absolute staging path, `OPENCODE_DESKTOP_EXTENSION=../desktop-tab`, `OPENCODE_CHANNEL=dev`, `OPENCODE_TARGET` and the matched `OPENCODE_VERSION`. From packages/desktop-electron, use `bunx --no-install electron-vite build --outDir "$OPENCODE_SIGMA_QA_STAGE/out"`. Verify the main, preload, desktop and three extension renderers. Keep the base desktop build independent.
2. In the stage's resources directory, place the target service as opencode-cli and the native CLI as opencode-native, adding .exe on Windows. Supply approved thape-config defaults and runtime dependencies from a clean distribution checkout. Exclude service registrations, credentials, machine-local config and package-manager shims.
3. From the repository root, run `node script/stage-sigma-lite.mjs "$resources/sigma-lite" "$resources/opencode-cli" "$rune" "$OPENCODE_VERSION" "$node"` for Apple Silicon. Use the matching standalone Node executable from the service builder's verified Node cache and include its license. For Windows, use the .exe paths and append the adapter and matching Rune DLL as the last two arguments. Build the adapter with `bash script/build-sigma-windows.sh "$output/sigma-windows.exe"` using clang-cl and the Rune xwin cache. The receipt binds relative paths and digests to the unpacked layout. Stage after signing the individual binaries. Changing their bytes requires a fresh receipt.
4. In packages/desktop-electron, run `bun script/pack.ts` with the same environment. The private path creates a new image directory with Electron and the Lite shortcut together. It does not create a public installer, configure the production updater or install the CLI. Verify all receipt hashes against the resulting image, check platform signatures separately, and retain a digest of the entire image. A local receipt alone does not authenticate a distribution.

Use a dedicated OS login and retain the layout. Launch SigmaAgents QA first to enroll, then reopen it or use the adjacent SigmaAgents Lite QA launcher independently. The private profile is .sigmaagents-qa under the OS user's home. The standalone launcher takes the optional argument `--logout`. If enrollment withdrawal fails, restore profile write access and retry logout. If credential deletion fails after withdrawal, retry cleanup before enrolling. Keep the previous version and a closed-profile backup for rollback. Close both clients and verify idle retirement before switching images. Never merge a backup into a live profile or restore withdrawn enrollment markers. Use only approved accounts and endpoints. Unsigned and ad hoc images require separate trust review before distribution.

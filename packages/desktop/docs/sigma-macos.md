# SigmaAgents on macOS

The Tianhua fork has two macOS development builds. The signed-in **SigmaAgents Rune** app
embeds the WebUI for 7777, Cybros BI, and PLM Meeting and uses an isolated Sigma service.
**SigmaAgents Rune Dev** (`dev.sh --sigma-dev`) uses native Rune conversations and connects
to an existing `eric_dev` service. Electron remains the production client.

## Build and launch the signed-in app

Use Apple Silicon macOS 14 or later with Xcode Command Line Tools, the workspace Rust
toolchain, Bun, Node and the repository dependencies installed. The packager requires
two clean renderer checkouts at the revisions recorded by the desktop checkout:

- `packages/7777` uses the parent repository's gitlink. It supplies the shared WebUI for 7777 and Cybros BI.
- `packages/plm-meeting` is a separate worktree at the commit in [`scripts/sigma-macos/plm-meeting.rev`](../scripts/sigma-macos/plm-meeting.rev).

Use the approved tab policy, agent files and self-introduction skill from
`resources/thape-config`. Pass `--config /path/to/config` to use
another approved checkout. Export `THAPE_SSO_BEARER_API_KEY` through your normal credential
setup before running the packager. Keep its value out of commands and logs.

From `packages/desktop`, package the reviewed `opencode-cli` and `opencode-native` pair
and launch the app:

```sh
scripts/sigma-macos/package.py --pair /path/to/Resources --config ../../resources/thape-config --install
open "$HOME/Applications/SigmaAgents Rune.app"
```

The default pair directory is `target/debug/Resources`. Omit `--install` to package under
`target/sigma-macos`. With `--install`, the packager backs up a previous installation before
replacing it. Quit the previous app before opening the rebuilt bundle. Approve the macOS
Keychain prompt for SigmaAgents Rune if it appears after rebuilding.

The packager verifies the service pair against the pinned hashes and version, checks the
signatures and verifies employee sign-in. It builds both renderers with `bun run build:rune`,
embeds the first-party plugin with `sigma-step1` and signs the app. The shared WebUI goes in
`Contents/Resources/sigma-web`. Meeting has its own `Contents/Resources/sigma-meeting` tree
and loopback origin. Keep both asset trees read-only.

The launcher uses an employee profile under `~/Library/Application Support/SigmaAgents Rune`.
Its service has a separate registration, endpoint and database. You can run it alongside the
service registered in your normal `${XDG_STATE_HOME:-$HOME/.local/state}` directory.

### Build a new service pair

Use the reviewed pair for desktop or renderer changes. If the service sources change, build
and verify a new pair from the corresponding server, Core, protocol, CLI and migration sources.
End the account session in the old SigmaAgents Rune build before switching service versions.
Load the authorized `SIGMA_AES_128_ECB_KEY` through your credential setup, then run:

```sh
scripts/sigma-macos/package.py --build-pair --install
```

This updates the tracked pins in `apps/desktop/src/workspace/servers/sidecar/sigma/stage.rs`.
Review the pin changes and retain the printed `Resources` directory for future `--pair` builds.

## Verify the embedded tabs

Open **7777**, **Cybros BI**, and **PLM Meeting** in the sidebar. For each tab, wait for the
actual page to render and check its own title and composer. The presence of a sidebar tab
or an embed container is insufficient to establish that its WebUI loaded. If you are keeping
another `eric_dev` service running, verify its PID and registration stay the same before and
after launch.

## Navigation and trust

The public home.main slot normally shares the Home surface. The opt-in shell gives the bundled
Sigma contribution the entire tab body, with a private document URL only on that surface.
The plugin owns Embeds.CreateAsync and ui.embed. The browser engine owns the DOM and private
context. The native rail still offers service controls when the plugin or engine is unavailable.

The loopback listener serves packaged assets only. It never forwards requests to the service.
Each selected tab owns a fresh document and a scoped native lease. The native adapter consumes
typed messages before VM delivery. It binds requests to the admitted subject, endpoint, agent,
project directory, window and document, and uses the verified service registration internally.
An agent cannot supply a service URL, arbitrary route, credentials or filesystem destination.
The service determines import permissions. Only a durable Job link proves a child relationship.

Meeting requires a local, visible policy entry, matching profile keys and welcome,
an explicit private verifier decision, and a visible primary-capable agent in the
account's `e/work/agent-plm-meeting` directory. This directory stays reserved even
without the tab. The issuer seeds missing profiles without replacing local edits.

The Meeting tab uses the PLM project selector, file pane, recording controls and minutes
actions from the Meeting renderer. Rune fetches the signed-in employee's project catalog
from PLM and saves the selection to the project bound to the Meeting workspace.
File browsing and uploads stay inside that workspace. Recording keeps
running in the isolated Sigma service when you leave the tab. Return to Meeting and press
**Stop** to save the MP3 and request transcription in the selected conversation. macOS may
ask for microphone access the first time you start a recording.

The Rune bootstrap loads the authorized storage snapshot before importing the normal app.
Each document has fresh Solid stores, clients and streams. Acknowledged profile writes survive
tab disposal in the private profile. Changes still in flight can be lost on abrupt close.
The transport caps individual operations at 32 MiB, saved profiles at 24 MiB and active bridge
calls at eight. The renderer queues requests when the bridge is full and reserves capacity for
Stop. Ordered chunk acknowledgements serialize uploads. Normal SDK reconnects refresh history
and pending requests. Replayed prompts retain their admission IDs.

## Troubleshooting

### Browser engine failed to start

A failure across all three tabs can come from the shared browser engine. Check the required
`ENGINE_REVISION` in [`crates/browser-pane/src/installer.rs`](../crates/browser-pane/src/installer.rs)
and the revision in the launch log. The app requires an exact revision match. For example, a
build expecting revision 78 cannot use `158.0.7.76` from the update feed.

For local development, use a reviewed engine archive for the required revision. Verify the
archive SHA-256 against the trusted build record and confirm the local `index.json` lists that
archive and digest for `macos-arm64`. Set the file index and archive pin at package time:

```sh
engine_dir=/absolute/path/to/verified-engine
engine_sha256=$(shasum -a 256 "$engine_dir/engine.zip" | cut -d ' ' -f 1)
OPENCODE_BROWSER_ENGINE_SOURCE="file:$engine_dir/index.json" \
  OPENCODE_BROWSER_ENGINE_TRUST="sha256:$engine_sha256" \
  scripts/sigma-macos/package.py --pair /path/to/Resources --config ../../resources/thape-config --install
```

Keep the index and archive available on that machine. See [browser engine packaging](releasing.md#browser-engine)
for the release process.

### Offline or 429 after a tab opens

Older WebUI builds could hit the bridge's request limit while loading session data and show
**Offline** with a `429`. Repackage with both renderer revisions pinned by the current checkout.
The bridge now identifies capacity rejections that occur before a request reaches the service,
so the renderer can retry those automatically. A `429` returned by the service still appears
in the UI.

## Recovery

Exit without signing out retains the account. End account session records withdrawal before
service cleanup. If cleanup is interrupted, resume it with the matching trusted launcher.
Use the existing service handoff path for a managed service. Never take over an external owner.
For production fallback, leave the experimental profile isolated and use Electron with its own
service and data. Never start an older service against a database with pending stop records.
Preserve the updated database and use a verified pre-upgrade backup if data rollback is required.

## Develop against an existing local service

From `packages/desktop`, build and launch the native conversation tabs:

```sh
apps/desktop/scripts/dev.sh --sigma-dev
```

This installs `~/Applications/SigmaAgents Rune Dev.app` and connects it to the running service registered in `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/service-eric_dev.json`. Use the same command after the service restarts to reload its registration. The script runs the client alongside the existing service and keeps its desktop preferences in a separate directory.

The sidebar opens native conversations for 7777, Cybros BI, and PLM Meeting. **New conversation**
selects that tab's agent in the composer when the service advertises it for the current location.
For the embedded WebUI, use the [signed-in build](#build-and-launch-the-signed-in-app).

# SigmaAgents on macOS

This is an opt-in integration on the Tianhua fork. Electron remains the production client.
Ordinary OpenCode sessions use the native timeline and composer. The old 7777-rs presentation
crate is inactive. Keep it out of the desktop dependency graph.

## Building and packaging

Use the exact parent gitlinks, including the 7777 checkout. Run `bun run build:rune` in that
checkout to build one Solid application for both 7777 and Cybros BI. Run the same command
in the separate, ignored `packages/plm-meeting` worktree at the exact commit in
`scripts/sigma-macos/plm-meeting.rev`. The packager checks both clean revisions and
rejects redirected build outputs. The ordinary and shared
Electron entry points remain separate. Build from this desktop workspace with
`OPENCODE_RUNE_EMBED_PLUGINS=1 cargo build --locked -p opencode-desktop --features sigma-step1`.
This verifies compilation only. The managed app requires the launcher, the isolated profile,
a reviewed service pair, the approved tab policy and a compatible Rune browser engine.

The macOS packager verifies the staged Node service and Rust launcher first. It embeds the
first-party plugin in the host and copies the Vite output to `Contents/Resources/sigma-web`
beside `runtime/`. Meeting has its own `Contents/Resources/sigma-meeting` tree and
loopback origin. Keep both asset trees read-only. Build and verify the matching service
pair from the current server, Core, protocol, CLI and migration sources before changing
the pins. Neither a version string nor successful compilation establishes that provenance.
The standalone CLI default remains Node.

## Navigation and trust

The public home.main slot normally shares the Home surface. The opt-in shell gives the bundled
Sigma contribution the entire tab body, with a private document URL only on that surface.
The plugin owns Embeds.CreateAsync and ui.embed. The browser engine owns the DOM and private
context. The native rail still offers service controls when the plugin or engine is unavailable.
Use Electron if the engine is missing or the managed host cannot verify its service.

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
Use Electron for project workflows, audio, transcription, minutes and exports.

The Rune bootstrap loads the authorized storage snapshot before importing the normal app.
Each document has fresh Solid stores, clients and streams. Acknowledged profile writes survive
tab disposal in the private profile. Changes still in flight can be lost on abrupt close.
The transport caps individual operations at 32 MiB, saved profiles at 24 MiB and pending calls
at eight. Ordered chunk acknowledgements avoid overflowing the embed queue. Normal SDK
reconnects refresh history and pending requests. Replayed prompts retain their admission IDs.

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

The sidebar opens native conversations for 7777, Cybros BI, and PLM Meeting. **New conversation** selects that tab's agent in the composer when the service advertises it for the current location. The signed-in app described above provides the embedded WebUIs and project workflows.

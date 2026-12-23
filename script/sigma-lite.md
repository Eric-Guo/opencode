# SigmaAgents Lite managed development attachment

This is an opt-in Mac development workflow for a trusted, private OS account. The Rune host guard uses portable Rust. The supervisor uses macOS process and socket tools. It never starts or stops a service. Ordinary launches have no supervisor or grant route.

## Staging

1. Use a new private directory (0700) for each Electron account. Keep it outside all project trees. Launch disposable dev Electron with Desktop Tab enabled, a clean shell environment, the same absolute directory in `OPENCODE_DESKTOP_TEST_ROOT` and `SIGMA_LITE_ROOT`, and protocol registration disabled. Use an isolated home, a private config with a free fixed IPv4 loopback port and normal corporate sign-in. Keep provider variables and saved service environment overrides out of this environment. Electron must have an active account before initializing the managed service. Never point this at an installed profile.
2. Stage the matching dev CLI as Electron's `resources/opencode-cli`. Build ordinary Rune from `packages/desktop` with `OPENCODE_BROWSER_ENGINE_SOURCE='' OPENCODE_RUNE_SERVICE_FILE=service-eric_dev.json cargo build --offline --locked -p opencode-desktop --bin opencode-desktop`. Neither Sigma feature is required.
3. From the repository root, stage the signed binaries and the matching supervisor and plugin as a single private build. Supply the version from the CLI build output, independent of the service registration. Use a new staging directory outside the account root. The script references the executables in place and copies the launch files.

```sh
node script/stage-sigma-lite.mjs "$stage" "$service" "$rune" "$version"
node "$stage/sigma-lite.mjs" "$account" "$directory"
```

4. Keep the executables, staging directory and `lite-build.json` private. The supervisor checks the executables and four plugin files against their SHA-256 receipt. It passes the plugin directory through Rune's trusted development discovery path (`--plugin-dir`). This path trusts code in the directory. Keep only the staged files there. The plugin declares only `server-write` and runs in each managed window. No global plugin installation is needed. The optional final `--inspect` enables Rune's private development inspector. The launcher reports a lock on stderr and exits with 78 if it cannot attach. Resolve connectivity and open Lite again. Account changes require a separate Electron root. Never transplant a profile or run the native binary directly with a managed profile.

## Authority and recovery

Electron reads the selected employee through its own network session. Only a digest stays in private owner and confirmation files. The CLI independently checks current membership, decrypts Sigma entitlement, requires matching employee codes and provider access, and compares its digest before opening the account database. This establishes employee equality only. Provider ownership is a separate question.

The authenticated process-only `GET /_desktop/grant` response is uncached. Verified means the comparison passed. The random account scope selects storage. Each service starts with a new instance, local password and generation. A successful renewal extends the same generation. The 45-second deadline starts before verification, with renewal every 30 seconds and a 10-second verifier timeout. The service checks confirmation on requests and every 100 ms. Electron monitors token replacement and rejection every 100 ms and withdraws confirmation on explicit account exit. Ordinary quit leaves independent renewal running.

Electron’s existing project selector requests the PLM catalog through the service. Only the grant-bound lookup holds the sign-in bearer for this request. It checks authority before and after the lookup. A successful empty list is distinct from missing sign-in, refused access and an unavailable catalog.

## Starting a conversation

In Lite, choose **Select PLM project** in the title bar or command palette. Search by name, then use the arrow keys and Enter. Escape cancels. Hover over the short label to see the full name. Check the selection before pressing Send. Saving never submits a draft.

Both desktops store the catalog entry on the OpenCode project. A linked worktree uses its owning project. A session uses its saved project ID. The plugin reads raw service responses and uses the work package ID for selection. A conditional update rejects a stale revision. If another window changes the selection, check the new value and choose again.

The supervisor marks Lite requests. On the managed service, a draft lookup resolves the directory without creating a project. Only a confirmed unsaved folder can start without a choice. A failed lookup, pending save or missing plugin blocks a new draft. The native check runs before the composer hands off the draft. The service checks again before creation, including outbox replay. Existing sessions remain usable. The selection grants no access.

## Lock and recovery

An initial failure prevents managed startup. Later denial, missing confirmation, mismatch, unavailability or expiry retires the service through its normal shutdown path. The owner drops connections and releases its registration and database lease. A late success cannot reopen it. Electron can discover or start a fresh instance after successful verification. Reopen Electron if necessary, then reopen Lite. Lite never replaces a service.

On a managed restart, interrupted claims end as aborted and running child Jobs are cancelled. Pending user prompts, including steers, return to the queue with their original IDs and attachments. They stay parked even when you send another message. Review each entry in the original session. Use its Send or Steer action to deliver it, or Remove to discard it. The composer draft stays separate.

A 401 locks Lite. For a 403 the relay first checks the current grant, owner, registration and instance again. If these still match, the client receives the original denial and you can decide whether to retry. Failed verification locks Lite.

The supervisor checks the service owner, listener, peer sockets, registration and build. It gives Rune a dedicated loopback relay restricted to sockets owned by that child. This keeps the registration and Basic credential outside Rune. The relay handles HTTP and event streams, without WebSocket upgrade support. It polls the grant after each 250 ms interval, with a 900 ms response timeout. Display deadlines are bounded by the corporate expiry and 1.5 seconds from the poll start. A new host must signal readiness and receive a fresh deadline before restore. Pipe loss, changed authority, failed checks or deadline expiry end the entire native process. The host checks deadlines at render, at the existing client policy boundary and every 25 ms. Only drafts already persisted by Rune survive abrupt termination.

The trust boundary excludes hostile code running as the same OS user, arbitrary access to profile files and compromised staging. Storage is private to that OS account. This development workflow does not add at-rest encryption or OS sandboxing.

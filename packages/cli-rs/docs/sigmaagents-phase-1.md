# SigmaAgents Phase 1 · Rust CLI functional parity

## Implementation status

**19 December 2026 · Step 6A is complete locally on macOS arm64. Phase 1 remains open.** The release owner will run the Linux pipeline and native Windows acceptance. Keep the Node CLI as the default. Electron, packaging, update channels and the TypeScript server stay in place. Step 6B requires a separate decision after Phase 1 acceptance.

The local `eric_dev` code under test is `700dfe7a2bc`. The rebase moved `b9e01664572` from `645f8fda8b8` onto local `dev` at [9ff0cfa7b08](https://github.com/anomalyco/opencode/commit/9ff0cfa7b080affa80da19c34f2a7fd3b639667e). The [131 upstream commits](https://github.com/anomalyco/opencode/compare/645f8fda8b8f10c359a1118e0745c71b746fa99e...9ff0cfa7b080affa80da19c34f2a7fd3b639667e) include durable session recovery, immediate publication of the first streamed delta and Gemini Helium as the Google AI plan default in both TUIs. The fork stays on **2.5.3**.

| Step | Latest local evidence |
| --- | --- |
| 1 · Comparison harness | [Focused comparisons](testing.md#sigmaagents-phase-1) passed 43 CLI cases and three ACP suites in each of TS/TS, Rust/Rust and TS/Rust. |
| 2 · Generated files | All 12 file cases passed in each pairing. The Rust workspace covers ACP replay, live/history deduplication and preview fallback. |
| 3 · Service and configuration | Eight service tests and the desktop helper contract passed. The [SSO comparison](../parity/scenarios/C.8/service-sso.cli.ts) now requires the first `debug agents` call to find the bundled agent before SDK catalog reads. |
| 4 · Message IDs and shared tasks | All four ID cases passed in each pairing. Three shared workspace tests passed, covering both settings of `subagent_join`. See [recovery after the rebase](#recovery-after-the-rebase). |
| 5 · Debug agent, Nexus and CLI parity | 233 CLI comparisons, 30 Nexus tests and nine interactive wizard comparisons passed. |
| 6A · Local functional acceptance | [Media jobs, usage reporting and local verification](#step-6a-local-acceptance) complete. [Linux and Windows acceptance](#remaining-phase-1-checks) pending. |
| 6B · Rust-first distribution | Deferred. No change to the default executable or desktop service selection. |

Rust `run` handles live files and history, ACP replays supported files with the assistant message ID, and the TUI renders a label with an optional inline preview. See [local write behavior](../parity/deviations/C10-generated-files.md) and [Low verbosity](../parity/deviations/RM-generated-files.md).

Earlier CI history for steps 1–4 includes [pipeline 48767](https://git.thape.com.cn/ai/opencode/-/pipelines/48767) at `754fe1be8ce`, which passed, and [pipeline 48806](https://git.thape.com.cn/ai/opencode/-/pipelines/48806), where the Rust checks passed and the [Patchmark differential test](https://git.thape.com.cn/ai/opencode/-/jobs/557018) timed out.

### Step 3 verification

- [Debug paths](../parity/deviations/C09-db-channel.md) match the fork's DB naming and trimmed config override. The [desktop launch test](../crates/cli/tests/desktop-service.ts) passed on macOS with source, dev preview and packaged 2.5.1 builds. It exercises the existing Electron helpers with isolated homes, real CLI processes, authenticated HTTP and SSE, version handoff, reconnect and shutdown. It does not start Electron.
- [Service ownership](../parity/deviations/O89-service-stop-pid.md) now covers legacy filename migration, Linux execution domains, PID reuse, Windows creation times and registration changes during stop. The Linux service and local tests ran in a container with Bun 1.4.4. Windows checks are cross-target compilation and Clippy only. Native Windows runtime verification is still needed.
- [SSO and configuration](../parity/deviations/C08-service-sso.md) use synthetic credentials, real decryption and a local Console fixture. Managed and explicit clients see the same redacted configuration. The TS server retains identity and plugin ownership. [Native logout](../parity/deviations/C42-logout-config-dir.md) revokes one refresh token after a cold version handoff with a custom config directory.
- Native `serve` accepts `--allow-remote-audio` and `--workspace-sharing` and forwards the original arguments. P-CLI covers invalid inputs, a loopback sharing owner, authenticated audio routing and shutdown. The existing server tests cover remote denial and opt-in with a test recorder.

### Step 4 verification

- [Persistent-shell cleanup](https://github.com/anomalyco/opencode/pull/71528) now sends `quiet=true` in both clients. The [lifecycle case](../parity/scenarios/C.10/message-id-jobs.cli.ts) waits for a finite job, cancels the new persistent shell and leaves the existing shell alone. [Rust prompt tests](../crates/cli/src/run/prompt.rs) check the query and empty request body on normal exit and abort, including descendant shells.
- [Location reload handling](https://github.com/anomalyco/opencode/pull/71748) is included. All 186 tests across [permissions](../../core/test/permission.test.ts), [model requests](../../core/test/session-permission-decline.test.ts) and [session steps](../../core/test/session-step.test.ts) passed. Allowed tools continue through reload. A pending permission cancelled by reload can be retried, while explicit rejection still takes precedence.
- Ordinary Rust `run` accepts the hidden `--message-id` and uses the same ID for admission, delivery, history and pending cancellation. Tests disable the TS executable for explicit-server runs. A same-session retry retains the first payload, and cross-session reuse fails without another model call.
- Rust delegates shared `run`, shared `session list` and `task status|result|cancel` to the TS CLI. The owner generates the message ID. [Invalid combinations](../parity/scenarios/D.1/workspace-errors.cli.ts) include caller-supplied message IDs in shared mode.
- [Workspace tests](../parity/cli/workspace.test.ts) use a shared owner with unconditional subagent joining. A detached task survives client exit. Retrying before and after completion yields one task, one session and one model call. Both clients agree on output, session listings and cancellation (exit 130). Changed payloads conflict at the request file or, after its removal, at the durable task (`task_id_conflict`). An indeterminate result prevents automatic resubmission.
- A separate shared task calls `tools.opencode.session.prompt` to reach the ordinary run's session. Replaying it preserves one delivery and the sender's `sessionOrigin` metadata. The sender makes two model calls and the recipient makes one.

#### Recovery after the rebase

The [doorbell migration](../../core/src/database/migration/20261218030000_session_doorbell.ts) moves restart state from the inbox to the session. The fork's [coordinator](../../core/src/session/run-coordinator.ts) still captures an active execution before asynchronous reads so that a concurrent resume observes its result. [Regression tests](../../core/test/session-run-coordinator.test.ts) cover the race.

On the rebased baseline `a3378ba5bfa`, Core passed 9,476 tests with 43 skipped and Server passed 325 with three skipped. A disposable SQLite exercise covered upgrade, downgrade, re-upgrade and reopening with pending and cancelled work. Retrying the same ID during recovery preserved one delivery in the exercise. This verifies the tested admission and recovery paths. It does not guarantee exactly-once execution of external side effects. The subsequent Step 6A changes are confined to `packages/cli-rs`.

### Step 5 verification

At `47b93e5b1ee`, the post-rebase run confirmed the CLI, wizard, Nexus and fixture results using the same checkout for both clients. The live Nexus check below was performed earlier. The [57 upstream commits reviewed since Step 4](https://github.com/anomalyco/opencode/compare/b28cbddde4d9a6078b0fde460e7f1f674411d215...d6b5b7194dede8b237117b592298e79907c914fc) include transcription timing, streaming, TUI telemetry and desktop changes. They left CLI dispatch and the generated Rust endpoint methods unchanged. The fork's `debug agent` and `nexus` remain the reference for this step.

- The full macOS CLI comparison passed **233 of 233** cases. All nine interactive wizard comparisons passed.
- The native [debug agent handler](../crates/cli/src/commands/debug.rs) discovers the managed service and waits for plugins on the client. [Eight CLI cases](../parity/scenarios/C.1/agent.ts) check a cold plugin list, ID-before-name selection, tool availability, JSON object parameters and the exact request body. A successful execution makes one tool call. Refusals make none. On a cold directory the service can still load tools after the first plugin appears. Both clients printed the exact tool map returned at the time of the request and agreed after loading finished.
- The command table, wizard prompts, help and usage errors now compare all 57 reference paths, including the root. The last C00 exclusions are gone. Wizard tests cover the new agent choice, the Nexus action list and the workspace-sharing prompt before the session limit.
- The [30 Nexus comparisons](../parity/cli/nexus.test.ts) disable the TS executable for native cases. Delegated cases run the matching TS client from source. The suite uses temporary service registrations, loopback endpoints and synthetic credentials. [C40](../parity/deviations/C40-handler-errors.md) documents the difference in error presentation.
- Both CLIs also used one running OpenCode service connected to a local Nexus server. The default command and eight read-only actions (`status`, `account`, `extensions`, `runners`, `settings`, `schedules`, `memory`, `mcp`) returned identical stdout, stderr and exit status. The delegated `manage` workspace listing and ACP initialization also matched. The service stayed ready with the same PID. The [managed runtime](../../nexus-runtime/src/runtime.ts) owns pairing and credentials, so Rust calls the OpenCode API instead of opening another connection directly to Nexus.

| Nexus action or option | Implementation | What the comparison checks |
| --- | --- | --- |
| Default, `status`, `account`, `runners`, `extensions` | [Rust](../crates/cli/src/commands/nexus.rs) | Correct endpoint, JSON output and member denial |
| `schedules`, `memory`, `mcp` | Rust | Catalog kind and pagination cursor |
| `settings` | Rust for reads, [TypeScript](../../cli/src/commands/handlers/nexus.ts) for `--json` | Read and update payloads |
| `pair` | Rust for ordinary pairing, TypeScript for `--api-key-stdin` | Absolute directory, import payload, URL and code |
| `login`, `logout`, `disconnect` | Rust | Login URL, silent logout and disconnect response |
| `configure`, `manage` | TypeScript | Extension patch and schema-validated management command |
| `jobs`, `persona`, `web-fetch` | TypeScript | Positional arguments, stdin, raw local response and status |
| `run` | TypeScript | Text, JSON, live event order, attachment upload, SIGINT and SIGTERM |
| `acp` | TypeScript | Stdio initialization and missing member credentials without a second login |

### Step 6A local acceptance

**19 December 2026 · macOS arm64** · Bun 1.4.5 · Rust 1.100.1 · packaged Node 26.15.1 · SigmaAgents 2.5.3, dev channel.

- **Jobs** (`1c1c6b3cff8`, generated declarations in `6646899a401`). The [Rust popup](../crates/tui/src/subagents/popup.rs) lists the root session's own scripts, images and videos. It shows filenames, progress or phase, elapsed time and the image model when space permits. One `ctrl+d` cancels the selected job. A scripts-only list keeps the Scripts label. The [composer test](../crates/tui/tests/all/composer.rs) exercises live progress, cancellation by job ID and the transition back to Scripts. The [X04](../parity/deviations/X04-subagents-view.md) popup and single footer pill remain intentional.
- **Cache usage** (`c9519dce5ab`). The sidebar distinguishes cold starts from models without known cache support. Prompt cache hits use input, reads and writes, excluding output and reasoning. A partial hit never rounds up to 100%. The footer and mini show reuse when space permits. Debug token details show per-step hits. The [sidebar](../crates/tui/src/routes/session/sidebar.rs) reserves one column for the vertical scrollbar so that a new cache line can cause overflow without reflowing the content. The [transcript](../parity/scenarios/E.6a/transcript.app.ts), [sidebar](../parity/scenarios/E.14/sidebar.app.ts) and [light-theme variant](../parity/scenarios/rs-theme-colors/tokyonight-light-sidebar.app.ts) were each recorded twice from TS with identical output.
- **Subagent spending** (`cf45608fd6a`). The root total already includes descendants. The sidebar and optional footer cost display identify the included portion. The popup and [tool rows](../crates/tui/src/routes/session/tools/subagent.rs) show child costs. [Q01](../parity/deviations/Q01-quiet-chrome.md) keeps numeric footer costs opt-in through `session.footer_cost`.
- **Cold SSO discovery** (`5276963ab71`). Both one-shot clients find the fixture agent on a cold location. The fixture checks skill discovery independently. The shared server continues to load plugins asynchronously.

| Verification | Result at the local baseline |
| --- | --- |
| CLI, ACP and services | 233/233 full CLI comparisons, 129/129 focused CLI pairs, 9/9 ACP suite comparisons, 30/30 Nexus tests and 3/3 workspace scenarios passed. The source comparisons use the TS checkout under Bun. |
| Packaged Node | All four [ACP subprocess checks](../../cli/test/acp) passed through each client with the headless Node backend, covering extra directories, prompt content, stdin EOF and server death. Separate cancellation checks passed through both clients on the rebased baseline. The [desktop helper test](../crates/cli/tests/desktop_service.rs) passed with matching 2.5.3 binaries, covering service launch, authenticated reconnect, handoff and quit. This exercises Electron's platform-independent helpers. The installed Electron app, installer and update flow remain outside this test. |
| Rust and plugins | The locked workspace with TS required passed 2,512 tests with 32 ignored and zero failures, including 1,209 enabled TUI integration tests and all 95 P-APP recordings. The default plugin machine suite passed nine tests and skipped four optional fault runs. |
| Terminal | All 11 PTY comparisons passed, including nine wizard paths, the SSO footer and the exit summary. Editing after empty-history continuation matched all 1,500 cells and ordered writes. |
| Known visual differences | [Session list](../parity/scenarios/E.11a/session-list.sim.ts) and [messages](../parity/scenarios/E.6b/messages.sim.ts) matched ordered writes. The raw simulator exits nonzero on the same seven Q01 checkpoints. Rust uses the last row and omits the idle session directory. Both sides' text captures match prior captures after accounting for sandbox paths and the randomized placeholder. No comparison rule changed. |
| Repository checks | Rust formatting, locked workspace Clippy with warnings denied, standard fixture drift and root `bun run check` all passed. The root check completed all 46 tasks with existing warnings. |

The first workspace run overlapped fixture generation. The CLI output tests encountered missing files, the TUI replay found three stale recordings and the bundled Bun probe failed once. The probe passed in isolation and on the clean rerun. Its initial failure remains unexplained.

#### Remaining Phase 1 checks

1. **Linux** · Run the existing GitLab pipeline on the published rebased revision. Record the SHA, pipeline URL, overall result and retained CLI, ACP, workspace and Nexus results. Earlier green pipelines predate this rebase.
2. **Windows** · Run [native Windows acceptance](#native-windows-acceptance) on that revision. Record the native job and report. Also review the [TS service tests](../../cli/test/service.test.ts) for occupied ports and reserved ranges. Cross-compiling Windows packages on Linux provides no runtime evidence.

Keep Phase 1 open until both results have been reviewed. Rust owns client behavior including argument parsing, HTTP/SSE, TUI, ACP stdio and service coordination. The TS server owns authentication, plugins and model execution. Shared workspace commands, task operations and the Step 5 Nexus actions marked TypeScript still depend on the TS CLI.

#### Native Windows acceptance

1. Register a native Windows runner for project 436 with the **`windows`** tag and the PowerShell shell executor. Install Git, tar, Node.js, the Bun version in the root `package.json`, MSVC Build Tools with the Windows SDK, and rustup with the [pinned Rust toolchain](../rust-toolchain.toml). The runner needs access to the submodules, the Nexus UI checkout and the OpenTUI release archive.
2. Set `SIGMA_WINDOWS_CI=1` in GitLab and start a new pipeline. The [`windows-cli-rs` job](../../../.gitlab-ci.yml) is absent until enabled. Once enabled it requires a matching runner and blocks the pipeline on failure.
3. Verify the [test report](../../../.gitlab/windows-cli-rs.ts) in `reports/windows-cli-rs/`. The job retains logs for seven days, including failed runs. Require eight [service and pairing tests](../crates/cli/tests/service.rs), the [desktop launch, reconnect, handoff and quit test](../crates/cli/tests/desktop_service.rs), and [Windows owner replacement protection](../crates/service/src/stop.rs). A missing pass fails the job even if Cargo exits successfully.

Windows may retain a stale registration after terminating the owner. Verify process identity, exit and port release. Record the passing pipeline, commit and Windows job here before Phase 1 sign-off.

### Step 6B distribution decision

After Phase 1 acceptance, decide separately whether to ship Rust as the default CLI alongside a private Node executable. Preserve the Electron service contract and verify clean install, upgrade, rollback, service handoff and reconnect before changing distribution. A standalone Rust backend or a desktop migration requires a separate plan.

### Earlier Step 6 evidence

**18 December 2026 · Before the rebase onto 9ff0cfa7b08**

All 13 jobs in [pipeline 48822](https://git.thape.com.cn/ai/opencode/-/pipelines/48822) passed on `eric_dev` at `31388486f3a`, including the unit suite that failed in [pipeline 48812](https://git.thape.com.cn/ai/opencode/-/pipelines/48812). The replacement test now waits for the previous owner to exit. Both client variants allow two seconds for startup and failure detection. All runners used Linux, including the Windows packaging job. This pipeline predates the native Windows job.

The desktop contract and all eight service tests previously passed on macOS arm64 and Linux arm64 with the TS server from source. The updated tests passed on macOS arm64 with Bun 1.4.5.

#### Terminal behavior

- The [Kimi recovery dialog](../crates/tui/src/routes/session/fallback.rs) shows the previous and promoted connections and the local cooldown deadline once per assistant message on the mounted session. Stay is selected initially. Escape dismisses the dialog. New session keeps the model and opens a blank draft. The [Rust regression test](../crates/tui/tests/all/root.rs) covers duplicate and unrelated events, dismissal, both actions and zero writes. Both [TS dialog tests](../../tui/test/cli/tui/dialog-connection-fallback.test.tsx) passed.
- Existing startup handling preserved an editable draft on empty history and list failure. The [empty-history simulation](../parity/scenarios/C.13/continue-empty.sim.ts) matched all 1,500 cells after editing, with no writes or model calls. [Successful continuation](../parity/scenarios/C.13/prompt-continue.app.ts) still submits to the existing session.
- Home, statistics and the exit summary use the SigmaAgents wordmark. The [footer](../parity/scenarios/E.1/sso-footer.pty.ts) shows a nonempty client-side `THAPE_SSO_USER_NAME` and otherwise the version. A [server-only login](../parity/deviations/C08-service-sso.md) does not populate the client environment. The TS [default plugin list](../../tui/src/plugin/builtins.ts) omits which-key, so no default activation was added.

#### Acceptance evidence

| Area | Result |
| --- | --- |
| CLI and ACP | 233/233 CLI cases passed on macOS and Linux. All three ACP suites matched. Linux also passed the focused TS/TS, Rust/Rust and TS/Rust controls, three workspace tests and 30 Nexus tests. |
| Rust and terminal tests | The locked macOS workspace run with TS required had 11 failures. All three affected targets passed on rerun with fewer test threads, refreshed screens and a packaged TS executable on PATH. This covered 1,206 enabled TUI tests including P-APP and 74 local storage tests. The PTY footer and exit summary passed. The default plugin machine run passed nine tests and skipped four optional fault runs. Formatting, Clippy, fixture drift and root `bun run check` passed. |
| Shared server | Core and server suites covered Kimi rotation, permissions, MCP, generated media, session import, event feeds and subagent reporting after publication failures. Plugin interop verified structured 404 and unexpected 503 responses. These checks supplement the CLI and simulated-server comparisons. |
| Simulated sessions | [Session listing and deletion](../parity/scenarios/E.11a/session-list.sim.ts) and [compaction, failure and undo](../parity/scenarios/E.6b/messages.sim.ts) matched ordered writes. The raw comparator still reports seven screen mismatches. Inspection confirmed the [Q01](../parity/deviations/Q01-quiet-chrome.md) layout difference. Rust uses the last row and omits the idle session directory. The home logo, composer and footer shift down one row. No new comparison allowance was added. |

Read differences remain visible in the reports. TS reads [server flags](../parity/deviations/RM-flag-channel.md) and per-session forms and permissions. Rust reads pending requests [by location](../parity/deviations/O93-asks-by-location.md). Keep the [channel requirement](../parity/deviations/C41-pair-remote-channel.md), [config-aware logout](../parity/deviations/C42-logout-config-dir.md), [generated-file visibility](../parity/deviations/RM-generated-files.md) and [subagent popup](../parity/deviations/X04-subagents-view.md). The TS service still owns authentication, plugins and model execution. Shared workspace commands, task operations and the Nexus actions listed above still require TS.

## Original assessment

**Assessment on 16 December 2026** · `eric_dev` at `61029a273a9` · [GitLab pipeline 48732](https://git.thape.com.cn/ai/opencode/-/pipelines/48732) passed all 12 jobs.

The measurements and gap analysis below describe the checkout before steps 1–6.

Use the same checkout's [TypeScript CLI](../../cli/src/index.ts) and [TUI](../../tui/src/app.tsx) as the executable reference. Compare against [opencode-native](../crates/cli/src/commands/mod.rs). Use `eric-backup` at `dd45ddf0dc9` for historical intent. I checked the command definitions against that commit. The sole change there is the wording of `debug agent --params`, but the implementation also changed. Target today's JSON-only parser and experimental endpoints. Other differences include explicit-server tab storage, logout, plugin installation and web serving. Pin both sides to the same revision in future reports.

## Measured baseline

Local tests used macOS arm64, Bun 1.4.5, the Rust debug binary, isolated homes and local test servers. No live enterprise account, production service or installed Electron client was exercised.

| Comparison | Result | Interpretation |
| --- | --- | --- |
| Unfiltered `--help` for the root plus all 56 command paths in the TS fixture | 47 identical, 10 different after stripping ANSI and trimming | Root, upgrade, debug, debug agent, plugin, run, session list, nexus, task and serve differ. Rust also adds `--no-plugins`, `upgrade --check` and `plugin types`. A missing command can print parent help and exit 0. |
| [P-CLI](../parity/cli/run.ts) | **192 of 202 passed**. All 10 mismatches repeated with two workers. | See the triage below. This suite does not exercise every fork extension. |
| Assistant file in `run` | **8 of 8 differed**. All 16 invocations exited 0. | Each pair made matching normalized requests and had matching stderr. Only TS emitted the file. |
| [Real service interoperability](../crates/cli/tests/service.rs) | Passed | TS start → Rust stop, Rust start/restart → TS status, Rust port change → TS read and stop. Limited to the local channel on macOS. |
| Configuration and delegation | Passed for the shared subset | Both honored an isolated `OPENCODE_CONFIG_DIR` for config discovery and CORS set/get/unset. A stub selected by `OPENCODE_TS_BIN` received `serve --service` and `serve --stdio --port 0` verbatim and its exit 42 propagated. Neither new serve flag reached it. |
| ACP subprocess tests | 4 of 4 passed on each side directly | The original P-WIRE recorder timed out on TS. A temporary socket-based recorder with the same comparison logic matched additional directories and lifecycle. In 2 of 4 prompt-content comparisons, the title update and first text chunk arrived in reverse order. Three TS/TS controls matched. |

The ten P-CLI failures break down as follows. These counts are independent of the ten help differences.

| Cases | Finding | Next action |
| --- | --- | --- |
| C.0 completions for Bash, Fish, PowerShell and Zsh, C.15 piped-empty (5) | The fork commands and options are absent. The debug wizard omits `agent`. | Implement the command tree, wizard and completions together. Remove the corresponding exclusions as each path lands. |
| C.1 debug-paths (1) | With `OPENCODE_DISABLE_CHANNEL_DB=1`, TS reports `opencode-eric_dev.db`, Rust reports `opencode.db`. Explicit `OPENCODE_DB=test.db`, `:memory:` and matched local channels agree. | Correct [Rust diagnostics](../crates/cli/src/commands/debug.rs) and the stale [C09 explanation](../parity/deviations/C09-db-channel.md). [The TS server](../../cli/src/server-process.ts) selects the real database via [databasePath](../../cli/src/database-path.ts). No database move is indicated. |
| C.13 service-start and service-restart (2) | TS entered the TUI and timed out with exit 143. Rust used the failing backend fixture and returned 1. The fixture supplies a failing executable on PATH, while TS source starts itself. | Supply equivalent failed starts to both sides. Check the restart, registration cleanup and child exit independently. The successful cross-client lifecycle test covers a different path. |
| C.9 pair and pair-loopback (2) | Only the ephemeral local SSH port differed. Both comparisons passed after normalizing those two exact port positions. | Replace the [shell mask](../parity/scenarios/C.8/fixture.ts) with a portable, field-specific matcher. Check that the same port appears in the command and hint before normalization. |

## Functional gaps and ownership

### P0 · Preserve outputs and the service boundary

1. **Generated files are lost at the client.** [TS run](../../cli/src/run/noninteractive.ts) reconciles `session.file.generated` with assistant history. [Rust run](../crates/cli/src/run/prompt.rs) handles neither form. The eight comparisons cover live only, history only, both together and a remote URL, each in plain text and JSON. TS prints a saved path or URL in plain mode and one file record in JSON mode. Rust produced none and wrote no bytes. The [Rust store](../crates/store/src/messages.rs) already deduplicates by file ID. The [TUI row builder](../crates/tui/src/routes/session/messages/list.rs) explicitly skips assistant files. [Rust ACP replay](../crates/acp/src/replay.rs) falls through to tool handling where [TS replay](../../cli/src/acp/replay.ts) emits an agent message chunk. TUI and ACP are source findings pending dedicated runtime cases. Test assistant files separately from user attachments, tool results and the server's asset index.
2. **The server dependency is part of the deployment contract.** Rust owns argument parsing, service coordination, HTTP/SSE, the store, terminal rendering and ACP translation. [TsCommand](../crates/service/src/ts_command.rs) resolves `OPENCODE_TS_BIN`, a sibling `opencode`, then PATH. [Serve](../crates/cli/src/commands/serve.rs) forwards to TS. Managed and standalone starts launch TS, and ACP starts a private TS server. Uninstall, remote enablement and several plugin operations also use TS. An explicit remote client can connect to an existing server. Track client behavior and backend ownership independently. Never point the backend executable at the native client itself.
3. **Service identity and SSO need evidence before a switch.** TS embeds its channel, while Rust defaults to `latest` and reads `OPENCODE_CHANNEL`. The fork already maps `dev` to `service-eric_dev.json` on both sides. Rust's [registration](../crates/local/src/registration.rs) drops the TS `provenance` and `windowsStarted` fields and uses [different owner checks](../crates/service/src/stop.rs). Validate stale and replaced registrations on Linux and Windows against [TS ownership](../../client/src/service-provenance.ts). TS also runs [SSO after parsing](../../cli/src/index.ts) except for [workspace clients](../../cli/src/services/workspace-sharing/selection.ts). Rust has no equivalent pre-dispatch step. A delegated TS process can still perform SSO. Test the observable identity, entitlements, plugin loading and redaction separately for fresh, reused and explicit servers before deciding whether any extra client code is needed.

### P1 · Restore fork-specific workflows

| Missing or partial behavior | Implementation direction and acceptance test |
| --- | --- |
| [Shared workspace](../../cli/src/services/workspace-sharing/client.ts) and [task](../../cli/src/commands/handlers/task.ts) | Add `--workspace-sharing` to `serve`, `run` and `session list`, `run --request-id` and `--detach`, plus `task status/result/cancel`. Keep one TS owner and database. Forward the complete workspace invocation initially so it preserves the private filesystem protocol. Reject incompatible server, session and attachment options. Retry the same request ID against a real owner and prove one execution, identical results, explicit cancellation, detached recovery, exit 130 on cancellation and no automatic resubmission on unknown outcome. |
| [Hidden run message ID](../../cli/src/commands/handlers/run.ts) | In ordinary Rust `run`, preserve a supplied `--message-id` through admission and reconciliation. The test server accepted the TS run. Rust rejected the flag before any write. Test first admission, same-ID retry and a conflict, and reject it with workspace sharing. Keep it hidden in help. |
| [Serve flags](../../cli/src/commands/handlers/serve.ts) | Add `--allow-remote-audio` and workspace forwarding to the existing TS delegate. Verify default denial, authenticated opt-in and unchanged bind behavior. A sharing owner must run in the foreground on loopback. Test empty/relative roots, `--service`, `--stdio` and non-loopback hosts. |
| [Debug agent](../../cli/src/commands/handlers/debug/agent.ts) | Implement native discovery, client-side plugin readiness, ID-before-name lookup, enabled-tool checks and JSON-only params using the [generated client](../crates/api/src/generated/methods.rs). Test disabled, unknown and invalid inputs with zero tool calls. Compare exactly one call and the resulting JSON for valid input. |
| [Nexus](../../cli/src/commands/handlers/nexus.ts) | All 19 action choices lack native dispatch. Start with a clearly identified TS delegate for the full command, including `nexus acp`. Test default/status, account, runners, schedules, memory, mcp, extensions, settings, configure, manage, pair, disconnect, login, logout, run, jobs, persona, web-fetch and acp. Cover member-denied errors, cancellation, JSON and streaming output with local fixtures. Then move simple API-backed actions to generated Rust methods. Keep runtime-specific editor, job, persona and fetch behavior delegated until independently verified. |

### P2 · Terminal experience and documented choices

- Compare the [connection recovery dialog](../../tui/src/routes/session/index.tsx) for a failed step with a promoted connection. Show previous and promoted identities, cooldown and the new-session action once per assistant message. The Rust schema has the recovery field. I found no matching Rust dialog.
- Exercise [startup](../crates/tui/src/features/startup.rs) with `--continue --prompt` on empty history and list failure. TS restores a home draft. Rust leaves the target pending on an empty list. Verify an editable draft, zero unsolicited writes and the existing successful-continue behavior before changing it.
- Compare the SigmaAgents logo and [SSO name in the footer](../../tui/src/feature-plugins/home/footer.tsx) with the version fallback. Confirm whether which-key is actually activated in the shipped TS profile. It is exported and has bindings, but the default [plugin list](../../tui/src/plugin/builtins.ts) omits it. Do not infer availability from generated key names.
- Review existing [deviations](../parity/deviations/), particularly C41 channel matching, C42 config-aware logout, RM media behavior and X04 subagents. Retain the config override on Rust logout. Verify one revoke with cold plugins. Preserve explicit, justified Rust extensions.

## Implementation sequence

Each row is a reviewable change or a sequence of small changes. Keep the TS reference fixed while testing a Rust change. Use [the existing parity suites](testing.md) and record whether a result came from a native handler, a TS subprocess, or the shared server.

| Order | Work | Done when |
| --- | --- | --- |
| 1 | Establish a repeatable comparison on macOS and Linux. Add the eight file cases first. Fix the port mask, equivalent failed-service setup and ACP recorder shutdown in separate test changes. | TS/TS and Rust/Rust controls pass. The file cases still expose the missing Rust output. CI retains raw results and identifies known differences by scenario, with no blanket output filters. |
| 2 | Implement native file handling in `crates/cli/src/run/prompt.rs`, then ACP replay and TUI rendering in separate changes. | A live event followed by history produces one output per message/file ID. Compare bytes under the sandbox data directory, basename, URL passthrough, JSON shape, ordering, multiple files, reconnect and same-ID replay. ACP emits the file with its original message ID. The TUI shows a file row even without an image-capable terminal. |
| 3 | Correct DB reporting, test service ownership, configuration, SSO and the existing Electron launch contract. Add the two missing serve options. | The client can start, reuse, reconnect, restart and stop a compatible server without a duplicate owner. A stale record never terminates a replacement. Config, registration, channel, DB and version agree on local, dev and packaged builds. |
| 4 | Implement stable message IDs, workspace and task dispatch. Adapt the [real TS workspace test](../../cli/test/workspace-sharing/cli.test.ts) to run both clients against one controlled owner. | Repeated requests yield one task, one session and one model call. Status, result, cancel, session listing and stdout/stderr agree. A detached client can exit while its task continues. |
| 5 | Add native debug-agent support and staged Nexus support. Address shell completions and empty piped input. Regenerate affected fixtures through their generators. | All 19 Nexus actions have a named test and implementation owner. Remove the last two C00 exceptions (`debug agent` and `nexus`), retire C00 and resolve the five open CLI differences. |
| 6 | Address verified terminal differences and run the full acceptance matrix. | Every unexplained divergence has a reproducer and is fixed before sign-off. Report intentional deviations and remaining TS dependencies separately. |

### Acceptance matrix

- **Frozen desktop contract.** Exercise the commands used by [DesktopCli](../../desktop-electron/src/main/service/desktop-cli.ts), [BackgroundService](../../desktop-electron/src/main/service/background-service.ts) and [ServiceOptions](../../desktop-electron/src/main/service/service-options.ts) through an external test. Cover version parsing, initial CORS set/unset, saved environment, `serve --service`, registration and password, authenticated health/API and SSE reconnect without replaying initial settings. Check graceful quit, handoff and version mismatch on macOS, Linux and Windows. Keep desktop and submodule diffs empty.
- **Shared backend.** Compare both clients against one scripted HTTP/SSE server, then separate disposable copies of the same TS server and seeded data. Cover session create/prompt/steer/cancel, import/export, restart, replay and event resumption. Verify permission prompts, MCP cancellation, bundled agents/skills, SSO visibility, Kimi rotation, generated image/video retrieval and errors. Recheck structured plugin 404/503 handling and single subagent completion after publication failures. These are integration tests of TS behavior reached through Rust.
- **CI.** Run Rust fmt, Clippy, locked workspace tests with `OPENCODE_RS_REQUIRE_TS=1`, drift checks, CLI and ACP comparisons, then targeted P-APP, P-PTY, P-TUI and plugin machine scenarios. Run `bun run check` at the root and require the existing GitLab pipeline to stay green. Compare exit status, stdout, stderr, ordered writes, reads, event order, saved files and process cleanup. Never normalize away missing operations or changed message identity. Use synthetic credentials and disposable data.
- **Decision point.** Functional parity permits explicitly tested TS delegation. Report fully native coverage separately. A standalone Rust backend would require a separate migration decision covering server, database, tools, providers and plugin execution. Keep the current desktop entry point until an explicit cutover decision.

## Reproduce the comparisons

From `packages/cli-rs` with workspace dependencies installed, run the following commands individually in a Unix shell. The focused and full CLI comparisons both fail on differences in shell completions or empty piped input.

```sh
bun run cargo build --locked -p opencode-cli --bins
export OPENCODE_RS_BIN="$PWD/target/debug/opencode-native"
bun run parity:phase1
bun run parity:cli
bun run parity:acp
bun run parity:pty parity/scenarios/E.1/*.pty.ts parity/scenarios/C.15/*.pty.ts
bun run parity:sim parity/scenarios/C.13/continue-empty.sim.ts
bun run parity:machines
bun run cargo test --locked -p opencode-cli --bin opencode-native run::prompt
bun run cargo test --locked -p opencode-acp --test acp replay
bun run cargo test --locked -p opencode-tui --test all generated_
(cd ../core && bun test ./test/permission.test.ts ./test/session-permission-decline.test.ts ./test/session-step.test.ts)
OPENCODE_RS_REQUIRE_TS=1 bun run cargo test --locked -p opencode-cli --test service --test desktop_service
```

For full acceptance, put the checkout’s headless Bun build of `opencode` on PATH as in [GitLab](../../../.gitlab-ci.yml). Run `bun run check:drift` to completion before `OPENCODE_RS_REQUIRE_TS=1 RUST_TEST_THREADS=2 bun run cargo test --locked --workspace --no-fail-fast`. The generator replaces CLI fixtures that the workspace tests read.

For packaged desktop verification, set `OPENCODE_VERSION=2.5.3`, `OPENCODE_CHANNEL=dev`, `OPENCODE_RS_REQUIRE_TS=1` and `OPENCODE_TS_BIN` to the matching headless Node executable for `bun run cargo test --locked -p opencode-cli --test desktop_service`. The version must be set at compile time. The local-version test uses TS source. Rebuild with the normal local settings before source comparisons.

To inspect the seven Q01 differences, run `bun run parity:sim parity/scenarios/E.11a/session-list.sim.ts parity/scenarios/E.6b/messages.sim.ts`. The command exits nonzero on the screen differences and writes captures and request reports under `parity/out`.

Run the same ACP assertions without the recorder to separate subprocess behavior from transcript capture. The Rust pass still uses the TS backend. The four tests cover an additional directory, stdin EOF, server death and prompt content. The [Rust replay test](../crates/acp/tests/acp/replay.rs) and [TS replay test](../../cli/test/acp/replay.test.ts) cover assistant files separately.

```sh
(
  cd ../cli || exit 1
  bun test ./test/acp/*.subprocess.test.ts
  OPENCODE_ACP_TEST_BIN="$PWD/../cli-rs/target/debug/opencode-native" \
    OPENCODE_TS_BIN="$PWD/../cli-rs/parity/acp/opencode-ts" \
    bun test ./test/acp/*.subprocess.test.ts
)
```

For a minimal file-output comparison, run the following from the same directory. The fake server sends the same file twice, first through SSE and then in history. `QUJD` is a three-byte test payload. This tests transport and saving, independent of image decoding. Both sides should exit 0, print the path once and save `ABC`. Repeat with `--format json` to require one file event and no disk write.

```sh
bun run - <<'TS'
import { runCli } from "./parity/cli/run.ts"
import { assistant, event, server, textStep } from "./parity/scenarios/C.10/fixture.ts"

const file = { type: "file", id: "file1", mime: "image/png", filename: "image.png", url: "data:image/png;base64,QUJD" }
const path = "home/.local/share/opencode/generated/ses_run/image.png"
for (const side of ["ts", "rs"]) {
  const result = await runCli(side, {
    args: ["run", "hi"],
    server: server({
      events: () => textStep("Hello", [event("session.file.generated", { assistantMessageID: "msg_a", file }, 16)]),
      messages: [assistant([{ type: "text", text: "Hello" }, file])],
    }),
    collect: [path],
  })
  console.log(side, result.exit, result.stdout, result.files[path])
}
TS
```

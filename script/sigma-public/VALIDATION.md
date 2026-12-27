# Public Linux validation

## Post-rebase validation

Tested `50c75816351a3ea1ae8d9f94564f70e284b83058`, one commit above `eric_dev` at `081e322b4aa29dc8a4f21e09347a93c6af41480c`. Used a fresh local clone on Debian 13.7 x86_64 as an unprivileged user with global and system Git configuration disabled. The validation shell unset `THAPE_SSO_BEARER_API_KEY` before setup and testing.

- Bootstrap fetched the six public submodules from GitHub and installed 1,605 packages with the frozen lockfile. One cached maintenance run checked 1,694 installs across 2,059 packages without changes. Both runs passed workspace resolution, tab parsing and Electron preparation with Bun 1.4.5, Node 26.15.1 and Electron 44.9.1.
- All six submodule HEADs and index entries matched the parent gitlinks. The private configuration stayed uninitialized and `bun.lock` stayed unchanged.
- After maintenance, the detached HEAD, remote-tracking ref and worktree sync ref for each floating renderer matched its live GitHub tip (`nexus-ui` on `nexus_backend` and `plm-meeting` on `plm-meeting`). These results apply to the branches as fetched during this run.

`bun run check` passed all 47 tasks uncached. Running `bun test` from each package directory gave 2,582 passes and zero failures.

| Package | Tests passed | Production build |
| --- | ---: | --- |
| 7777 | 897 | 3,910 modules in 41.30s |
| nexus-ui | 553 | 3,811 modules in 35.81s |
| plm-meeting | 1,026 | 4,056 modules in 56.44s |
| desktop-tab | 106 | Tested through Electron smoke |

The three renderer builds ran sequentially with `bun run build`. Each produced a nonempty `dist/index.html` and left its worktree clean. The standalone Vite and desktop startup probes below were only run before the rebase.

### Electron smoke before the fixture fix

Each invocation of `bash script/sigma-public/smoke.sh` used a separate profile and keyring. The fixture also deletes the bearer key during initialization.

| Run | Exit | Result |
| --- | --- | --- |
| 1 | 0 | Passed the full suite. |
| 2 | 1 | Timed out waiting for “reloaded rail receives tabs and current presentation”. |
| 3 | 1 | Timed out at the same assertion. |

The reload failure was intermittent before and after the rebase. The same credential isolation applied to passing and failing runs. There is no evidence that missing credentials caused this timeout.

### Reload investigation

One additional diagnostic run reproduced the timeout with the original assertions and deadline. Temporary in-memory instrumentation observed the host presentation, rail subscription and DOM in the disposable clone.

- Immediately before reload, the host presentation included the fixture stylesheet. At 20 ms and 36 ms the host published replacements without it.
- The preload registers its state listener before requesting a snapshot. On resubscription the main process still had OpenCode active, but its current presentation already lacked the fixture stylesheet. The test observed `did-finish-load` at 198 ms.
- At about 2.2 seconds the DOM had all six tabs and OpenCode was current. The fixture locale, direction, motion, color variable and stylesheet were absent. The combined assertion eventually timed out.

The fixture's manual presentation raced with the real primary renderer's automatic updates. `DesktopEffects` in `packages/desktop-electron/src/renderer/desktop-app.tsx` republishes on theme, locale and document changes. The probe did not identify the exact trigger. The rail requests the latest snapshot on subscription, so waiting longer cannot restore a superseded value.

## Electron smoke after the fixture fix

Parent `ef0378d0e8` pins desktop-tab `c792b35d`. In `packages/desktop-tab/test/electron-smoke.ts`, the reload scenario now uses a dedicated window with a plain primary page. Only the fixture publishes presentation changes in that window. The test still exercises the real RPC bridge, preload and rail, and the main desktop window retains its integration checks. The assertions and timeout are unchanged.

- **5/5 independent full smoke runs passed** with `bash script/sigma-public/smoke.sh`. Each used a fresh profile and keyring with the bearer key unset.
- **25/25 consecutive rail reloads passed** in a separate stress run in a disposable clone. After each reload, the test verified the active OpenCode tab and the full presentation, including the fixture stylesheet. The rest of the suite also passed. The temporary loop was removed after verification.

## Verified sources

The parent pins these six repositories under Eric-Guo on GitHub. Use `git ls-tree HEAD -- packages/7777` or the corresponding path to look up a pin. The upstream branch is informational.

| Path under packages/ | Repository | Upstream branch |
| --- | --- | --- |
| 7777 | opencode-agent-7777 | main |
| desktop-bridge | opencode-desktop-bridge | main |
| desktop-electron | opencode-desktop-electron | main |
| desktop-tab | opencode-desktop-tab | v2 |
| nexus-runtime | opencode-nexus-runtime | main |
| thape-web | opencode-thape-web | main |

The two detached linked worktrees float on the branches in [worktrees.txt](worktrees.txt). To check their resolved commits against the latest fetch, run from the parent root after maintenance. A separate fetch can change the comparison if a branch moves again.

```bash
git -C packages/7777 worktree list
while read -r name branch; do
  tip=$(git -C packages/7777 rev-parse "refs/remotes/origin/$branch") || exit 1
  test "$(git -C "packages/$name" rev-parse HEAD)" = "$tip" || exit 1
done <script/sigma-public/worktrees.txt
```

## Pre-rebase validation

Tested on Debian 13.7 x86_64 as an unprivileged user. Used a fresh local clone of parent `ef201bcf11499511855d5d79020afaacc2686d30` without submodules, copied in the updated scripts and disabled global and system Git configuration. Bootstrap cloned the six public repositories over HTTPS with the existing credential helper isolation. Tool caches were warm. The private configuration submodule stayed uninitialized.

### Git update and preservation checks

Used disposable Git repositories with real commits and pushes. Only the URL prefix in a temporary copy of checkout.sh was changed to point to local repositories. The production script uses the public GitHub origins.

- Created both worktrees, repeated checkout, advanced main, rebased both branches and force-pushed them. Fetched separately before retrying checkout. Both detached worktrees reached the new tips while the six gitlinks stayed pinned. A forced rewind also passed.
- With an update pending, staged and unstaged edits and an untracked file each stopped checkout. The files survived, including with Git configured to hide untracked files. An ignored file colliding with an incoming tracked file also survived. With no update pending, edits and untracked files remained in place.
- An unpublished detached commit survived repeated attempts. Checkout refused an attached topic branch. After saving the commit on that branch and detaching at the remote tip, checkout succeeded.
- An older detached ancestor without a sync record advanced. A deleted remote branch failed the fetch despite an existing tracking ref. A mismatched primary HEAD was refused and stayed in place.

### Dependencies

- Bun 1.4.5 (a7733435c), Node 26.15.1, Electron 44.9.1. The setup uses Node environment proxy support and system CAs.
- The complete npm inventory is in bun.lock, SHA-256 `0a1d3c12d7e4827c8a92eb734634009a35b19af3f101f9a43e9245d926322bf2`. The external archive URL is codeload.github.com/anomalyco/ghostty-web/legacy.tar.gz/e91e38a9ceb13c566ddfa15185a9393849f712a9.
- @cybros/agent comes from packages/nexus-runtime/vendor/cybros-agent-0.1.0-history-import.tgz, SHA-256 `2c3eb81700b5896d0c5a0a74c0c0cadd9e36475ddc66390b58ac58606fa9e18e`.
- Optional Rune inputs from packages/desktop lock and toolchain files only. Rust 1.99.1, anomalyco/rune at 591bc516d500b169855c176a50eab40f38c11dec and anomalyco/psychoscript at 8e22e3f360341c831c7483b6fa3589da310fd180. No Cargo build performed.

### Command results

| Command or probe | Observed result |
| --- | --- |
| Fresh bootstrap and two cached maintenance runs | Frozen install added 1,605 packages. Maintenance checked 1,694 installs across 2,059 packages with no changes. Workspace checks, tab parser and Electron preparation passed. Both HEADs and sync refs matched live git ls-remote results. All six gitlinks matched and bun.lock stayed clean. |
| bun run check | Passed all 47 tasks uncached in 2m19.493s. |
| packages/7777 bun run build | Passed, 3,910 modules in 45.98s. |
| packages/nexus-ui bun run build | Passed, 3,811 modules in 47.61s. |
| packages/plm-meeting bun run build | Passed, 4,056 modules in 56.36s. |
| packages/7777 bun test | 897 passed in 115 files. |
| packages/nexus-ui bun test | 553 passed in 74 files. |
| packages/plm-meeting bun test | 1,026 passed in 129 files. |
| packages/desktop-tab bun test | 106 passed in 12 files. |
| packages/7777 bun dev | Vite served / and /src/entry.tsx on loopback port 4777 with HTTP 200. Stopping the process group during pre-transformation produced an esbuild EPIPE. Repeated both requests and exited cleanly via Vite’s quit command. |
| xvfb-run -a bash script/sigma-public/dev.sh | Built the CLI and combined renderer with all three renderer HTML files. Verified Vite connected and background service ready in a disposable home, then stopped it. |
| bash script/sigma-public/smoke.sh | Runs 1 and 2 passed proxy checks, then exited 1 at “reloaded rail receives tabs and current presentation”. Run 3 passed unchanged without the bearer key, including settings persistence, image downloads, mixed agents, development and bundled renderers, and multi-window isolation. |

All three builds produced dist/index.html and left clean renderer worktrees. Warnings included unused patches, blocked lifecycle scripts, lint spacing, ast-grep runtime resolution, CSS diagnostics, duplicate source map output and chunk sizes. Dependency trust settings were unchanged.

## Scope

The privileged apt path and other Linux images were not exercised. Native macOS and Windows packaging, enterprise SSO, model calls, Rune builds and private release validation were outside this run. The development environment has no dependency on those release steps.

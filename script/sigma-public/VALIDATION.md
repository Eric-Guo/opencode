# Public Linux validation

Tested on Debian 13.7 x86_64 as an unprivileged user. Used a fresh local clone of parent `ef201bcf11499511855d5d79020afaacc2686d30` without submodules, copied in the updated scripts and disabled global and system Git configuration. Bootstrap cloned the six public repositories over HTTPS with the existing credential helper isolation. Tool caches were warm. The private configuration submodule stayed uninitialized.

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

## Git update and preservation checks

Used disposable Git repositories with real commits and pushes. Only the URL prefix in a temporary copy of checkout.sh was changed to point to local repositories. The production script uses the public GitHub origins.

- Created both worktrees, repeated checkout, advanced main, rebased both branches and force-pushed them. Fetched separately before retrying checkout. Both detached worktrees reached the new tips while the six gitlinks stayed pinned. A forced rewind also passed.
- With an update pending, staged and unstaged edits and an untracked file each stopped checkout. The files survived, including with Git configured to hide untracked files. An ignored file colliding with an incoming tracked file also survived. With no update pending, edits and untracked files remained in place.
- An unpublished detached commit survived repeated attempts. Checkout refused an attached topic branch. After saving the commit on that branch and detaching at the remote tip, checkout succeeded.
- An older detached ancestor without a sync record advanced. A deleted remote branch failed the fetch despite an existing tracking ref. A mismatched primary HEAD was refused and stayed in place.

## Dependencies

- Bun 1.4.5 (a7733435c), Node 26.15.1, Electron 44.9.1. The setup uses Node environment proxy support and system CAs.
- The complete npm inventory is in bun.lock, SHA-256 `0a1d3c12d7e4827c8a92eb734634009a35b19af3f101f9a43e9245d926322bf2`. The external archive URL is codeload.github.com/anomalyco/ghostty-web/legacy.tar.gz/e91e38a9ceb13c566ddfa15185a9393849f712a9.
- @cybros/agent comes from packages/nexus-runtime/vendor/cybros-agent-0.1.0-history-import.tgz, SHA-256 `2c3eb81700b5896d0c5a0a74c0c0cadd9e36475ddc66390b58ac58606fa9e18e`.
- Optional Rune inputs from packages/desktop lock and toolchain files only. Rust 1.99.1, anomalyco/rune at 591bc516d500b169855c176a50eab40f38c11dec and anomalyco/psychoscript at 8e22e3f360341c831c7483b6fa3589da310fd180. No Cargo build performed.

## Command results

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
| bash script/sigma-public/smoke.sh | Exit 1 on both isolated runs. Proxy checks passed. Both runs timed out at “reloaded rail receives tabs and current presentation”. The earlier validation also observed an intermittent reload timeout. Investigate desktop-tab reload separately. |

All three builds produced dist/index.html and left clean renderer worktrees. Warnings included unused patches, blocked lifecycle scripts, lint spacing, ast-grep runtime resolution, CSS diagnostics, duplicate source map output and chunk sizes. Dependency trust settings were unchanged.

## Scope

The privileged apt path and other Linux images were not exercised. Native macOS and Windows packaging, enterprise SSO, model calls, Rune builds and private release validation were outside this run. The development environment has no dependency on those release steps.

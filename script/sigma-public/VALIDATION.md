# Public Linux validation

Tested on Debian 13.7 x86_64 as an unprivileged user, without sudo. Parent and submodules came from public GitHub over HTTPS. The second parent clone used --depth 1, --no-recurse-submodules and a disabled Git credential helper. Copied the proposed scripts into it and ran bootstrap and maintenance with global Git configuration disabled. Dependency caches were warm for that run. No private submodule initialization, registry credentials, VPN or private configuration were needed.

## Verified sources

All paths except the parent are under packages/. The first six child rows match the parent gitlinks. Branch containment was checked with git branch -r --contains HEAD. All child checkouts use detached commits.

| Path | GitHub repository under Eric-Guo | Branch | Commit |
| --- | --- | --- | --- |
| . | opencode | eric_dev | 892ec6f544b33f53d86cdf9002a88cf532cc6d3b |
| 7777 | opencode-agent-7777 | main | 23fb341ed20b41e32658ecd305851906e05d579b |
| desktop-bridge | opencode-desktop-bridge | main | 6897b16c4b9d89bd6d1f537ea43257cacd10e936 |
| desktop-electron | opencode-desktop-electron | main | 6522c7350b3e16117fd9fbef03ed26483328e50b |
| desktop-tab | opencode-desktop-tab | v2 | 036d44ccfcc1fa41e1168df472847798e8d4e5ce |
| nexus-runtime | opencode-nexus-runtime | main | bf21bbd6e4a935d70df9da8dc89a66e2115e7e0e |
| thape-web | opencode-thape-web | main | 19753bc976191215f9ccc2e23cd95a75ab4c7fba |
| nexus-ui | opencode-agent-7777 | nexus_backend | 2b6efc4a928e0cbc741778aed4fd3c183558c966 |
| plm-meeting | opencode-agent-7777 | plm-meeting | fc9533c28f4632f9fb8bc323c876a6c4c6f9d789 |

## Dependencies

- Bun 1.4.5 (a7733435c), Node 26.15.1, Electron 44.9.1. The original Node 24.22.3 rejected --experimental-ffi. Electron's initial direct fetch failed on this proxy network. Using Node's proxy support and system CAs fixed it.
- The complete npm inventory is in bun.lock, SHA-256 `410a13e2d9d9f5b3b2d0ba44c205021ecf4d919a419b08c2cf2a14c043d1cd2c`. The external archive URL is codeload.github.com/anomalyco/ghostty-web/legacy.tar.gz/e91e38a9ceb13c566ddfa15185a9393849f712a9.
- @cybros/agent comes from packages/nexus-runtime/vendor/cybros-agent-0.1.0-history-import.tgz, SHA-256 `2c3eb81700b5896d0c5a0a74c0c0cadd9e36475ddc66390b58ac58606fa9e18e`.
- Optional Rune inputs from packages/desktop lock and toolchain files only. Rust 1.99.1, anomalyco/rune at 591bc516d500b169855c176a50eab40f38c11dec and anomalyco/psychoscript at 8e22e3f360341c831c7483b6fa3589da310fd180. No Cargo build performed.

## Command results

| Command or probe | Observed result |
| --- | --- |
| git -C packages/7777 worktree list | Three detached entries. Git displays the primary under .git/modules/packages/7777. Its working root separately resolved to packages/7777. |
| bun install --frozen-lockfile | Exit 0, 1605 packages installed in 18.41s on first run. Repeat reported 1694 installs across 2059 packages with no changes. Lockfile clean. |
| bun pm ls | All eight paths accounted for, including five nested thape-web packages, plus public @opencode/thape. |
| bun run check | Exit 0 twice. 47/47 tasks uncached in 1m39.544s and 1m28.478s. |
| packages/7777 bun test | 897 passed, 0 failed in 115 files. |
| packages/7777 bun run build | Exit 0, 3909 modules, 48.72s. |
| packages/7777 bun dev | Vite 7.3.7 started on 4777. Fetched index and src/entry.tsx (HTTP 200), then stopped it. |
| packages/desktop-tab bun test | 106 passed, 0 failed in 12 files. |
| packages/desktop-tab bun dev under Xvfb | With the generic config and per-process key, CLI bundle built, Electron started, service ready and Vite connected. Verified 7777.html, nexus-ui.html and plm-meeting.html in the combined output. Stopped the long-running server. |
| bash script/sigma-public/dev.sh under Xvfb | Reached Vite connected and v2 CLI background service ready using the temporary configuration directory. Terminated intentionally. |
| bash script/sigma-public/smoke.sh | Exit 0 on the isolated run. Electron reported success for proxies, settings, mixed local/web agents, image saving, multi-window isolation and Nexus Browser. |
| Fresh tool cache | Replayed the final bootstrap on a third local clone of the same parent with a new XDG_CACHE_HOME. Public submodules cloned, 1605 packages installed in 17.03s, maintenance reported no changes in 242ms. |
| Cached bootstrap and maintenance | Exit 0. Temporary README edits in all three 7777 checkouts retained their SHA-256 hashes across bootstrap. An intentional 7777 mismatch at 5507074 was refused without moving HEAD. Restored the test checkout manually. |
| Change capture | With those edits the parent showed only a dirty 7777 gitlink. Neither ignored worktree appeared in the parent diff. Verified local Git behavior only. No hosted PR or remote capture was attempted. |

An earlier plain Xvfb fixture timed out in Nexus pairing without a session keyring. The project rejects plaintext Linux storage. A run with the disposable keyring timed out on reload of the tab bar. The final standalone run passed unchanged project assertions. Treat the reload check as potentially timing-sensitive.

Warnings included unused dependency patches, blocked dependency lifecycle scripts, ast-grep runtime resolution, lint spacing diagnostics, CSS pseudo-elements and chunk size. Left checks and dependency trust policy intact.

## Scope

The privileged apt path and other Linux images were not exercised. Native macOS and Windows packaging, enterprise SSO, model calls, Rune builds and private release validation were outside this run. The development environment has no dependency on those release steps.

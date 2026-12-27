# SigmaAgents development on public GitHub

Use a dedicated Linux x86_64 checkout. All source comes from GitHub. The package manager and OS still need public binary and package registries. No GitLab account, VPN, API key or corporate defaults are needed.

```bash
git clone --branch eric_dev --no-recurse-submodules https://github.com/Eric-Guo/opencode.git
cd opencode
bash script/sigma-public/bootstrap.sh
source script/sigma-public/env.sh
bun run check
(cd packages/7777 && bun test && bun run build)
(cd packages/desktop-tab && bun test)
```

Use a revision containing these scripts. To reproduce a particular build, check out the recorded parent SHA and apply the matching setup patch if it predates these files. See the [tested inventory and results](VALIDATION.md). Source `env.sh` in each new Bash shell. The scripts leave shell profiles alone.

## Codex Cloud settings

| Setting | Value |
| --- | --- |
| Repository | `Eric-Guo/opencode`, `eric_dev`, checkout at repository root, automatic submodules off |
| Base | Linux amd64, Debian 13 desktop with Node/npm, Git, curl, Python 3, build-essential, GTK 3, NSS, GBM, ALSA, X11, xauth, xkbcomp, dbus-run-session and libsecret. Alternatively use Ubuntu 24.04 with apt access. Run Electron as a regular user. |
| Resources | Tested with 4 CPUs, 16 GiB RAM and 30 GiB free. Run heavy builds sequentially. |
| Setup | `bash script/sigma-public/bootstrap.sh` |
| Maintenance | `bash script/sigma-public/maintain.sh` |
| Shell initialization | `source script/sigma-public/env.sh` from the checkout before Bun commands |
| Secrets and required user variables | None. Leave proxy and CA settings supplied by the environment intact. |
| Network | Allow outbound HTTPS during setup and maintenance to github.com, codeload.github.com, release-assets.githubusercontent.com, objects.githubusercontent.com, registry.npmjs.org and deb.debian.org. Permit configured apt mirrors including security updates over their configured protocols. Allow loopback for development and Xvfb. |
| Cache | Keep the same user, HOME and checkout path. Retain ~/.cache/sigma-public, ~/.cache/electron, ~/.npm and ~/.bun/install/cache. Cache the checkout as a unit including .git/modules if possible. Recreate from a clean parent when moving machines. |

If GitHub access is limited by repository, allow the parent, the six Eric-Guo repositories listed in the inventory, anomalyco/ghostty-web and electron/electron release assets. Enable the same network access during tasks that repair caches. No inbound ports are required for tests. For a personal renderer preview use port 4777. The Vite configuration listens on all interfaces and accepts all hosts, so keep access private.

Bootstrap uses apt on Debian/Ubuntu with root or sudo. On the unprivileged Debian 13 desktop it extracts checksum-pinned Xvfb and GNOME Keyring packages into the user cache if needed. Other unprivileged images must supply system dependencies. Maintenance reads Bun from package.json and Node from packages/cli/script/node-version.ts. It installs versioned Linux binaries through npm, initializes pinned sources, runs the frozen install, checks Bun's workspace list and the real tab parser, and prepares Electron. The environment enables Node's system CA store and selects its environment proxy support when HTTPS_PROXY is set. Keep localhost and 127.0.0.1 in NO_PROXY on proxy networks.

## Development

Start the standalone renderer with `(cd packages/7777 && bun dev)`. Its /api proxy defaults to localhost:4096. Override VITE_OPENCODE_SERVER_HOST and VITE_OPENCODE_SERVER_PORT for your local service. Model inference needs a provider configured separately. Build and test from the package directories above.

Run `bash script/sigma-public/dev.sh` for the public desktop. It runs the project's `cd packages/desktop-tab && bun dev`, which selects the extension and invokes the Electron host. It builds a local Node CLI without Rune Web, then builds the combined renderer and starts Vite. Set `SIGMA_RENDERER_URL=http://localhost:4777` on this command for hot reload of a running standalone renderer. Otherwise the local tab uses the built HTML.

The wrapper copies the generic sigmaagents.jsonc into a temporary OPENCODE_CONFIG_DIR unless a custom directory is already supplied and generates a fresh 16-byte build value for SIGMA_AES_128_ECB_KEY if absent. It only applies to the dev subprocess. The local key cannot enable corporate SSO. Never distribute a public development bundle as a release. For internal development use the original entrypoint and normal environment. No shared setup step reads or writes the private config checkout. Public packages/thape remains installed.

For headless Linux use a sandbox-capable non-root user and run these separately after sourcing env.sh.

```bash
xvfb-run -a bash script/sigma-public/dev.sh
bash script/sigma-public/smoke.sh
```

The smoke script runs the project’s bun run test:electron inside Xvfb and a disposable D-Bus session with an unlocked temporary keyring. Nexus rejects plaintext storage. See the validation report for the results. Electron can log missing system D-Bus warnings in containers. Verify service readiness and Vite connection before stopping dev. Avoid sharing raw dev logs because local service credentials can appear in them.

### Release and Rune boundaries

The public target is source development and renderer builds. The release inventory in script/sigma-inputs.mjs verifies clean independent inputs including private defaults. Electron Builder packages those defaults and their dependencies. Rune's macOS package.py expects distribution files and meeting tools. script/sigma-lite.mjs manages an installed Lite distribution and enrollment. None is called by this bootstrap. Leave those checks and the private submodule unchanged. Never run unscoped submodule update or sync in the public checkout.

Rune is a separate optional workflow. Read packages/desktop/AGENTS.md. Install rustup, the pinned toolchain and platform libraries, allow static.rust-lang.org, crates.io, index.crates.io, static.crates.io and the Cargo Git sources listed in the inventory. Run all Cargo commands and Rune scripts from packages/desktop. Use `cargo run --locked -p opencode-desktop` and inspect the app or a fixture. Do not add or run Rune tests. For embedded web builds use `pwsh scripts/web.ps1 -NoServe` there, or supply OPENCODE_WEB_DIR to the CLI. The desktop dev flow uses --skip-web-ui.

## Updating pins and keeping changes

The six submodule commits come from HEAD. The index must match. The local submodule URL settings live in .git/config. No branch tracking option can substitute branch tips. A different origin, mismatched HEAD, staged gitlink, missing commit or orphaned submodule storage stops setup. Preserve edits and use a fresh clone for a different pin set. Maintenance leaves existing checkouts at their current commits and accepts source edits at matching pins.

For a worktree update fetch the named branch in packages/7777, review the desired revision and verify it with `git -C packages/7777 merge-base --is-ancestor SHA origin/BRANCH`. Change only its full SHA in worktrees.txt. After saving work, switch the corresponding clean worktree with `git -C packages/nexus-ui switch --detach SHA` or the plm-meeting equivalent. Run maintenance, `git -C packages/7777 worktree list`, checks and renderer tests. For submodules review and stage the intended gitlink in the parent and record the parent revision before rerunning setup. Make nested commits available to consumers before referencing them.

### Returning work from Cloud

Treat each checkout as a separate deliverable. A parent Git patch records gitlinks and omits ignored worktrees. Do not rely on a parent task diff or PR to preserve nested files. Check status in each directory before ending the task. Create a separate topic branch per checkout before committing, including distinct branches for the shared 7777 repository.

For an uncommitted handoff, review and stage intended files explicitly in each repository, including new files. Then export a patch per directory outside the checkout. This example assumes the matching pinned HEAD and no local commits.

```bash
out=$(mktemp -d ../sigma-changes.XXXXXX)
for name in 7777 nexus-ui plm-meeting desktop-bridge desktop-electron desktop-tab nexus-runtime thape-web; do
  dir=packages/$name
  git -C "$dir" status --short
  git -C "$dir" rev-parse HEAD > "$out/$name.base"
  git -C "$dir" diff --cached --binary HEAD > "$out/$name.patch"
done
git rev-parse HEAD > "$out/parent.base"
git diff --cached --binary HEAD > "$out/parent.patch"
```

Check for unstaged and untracked work before downloading the reviewed files from Cloud. For local commits also export `git -C DIR format-patch --binary --stdout BASE..HEAD` per branch. Restore at each recorded base, apply commit series with git am, then use `git -C DIR apply --check PATCH` and `git -C DIR apply --index PATCH` with absolute paths for nonempty patches. Verify status and tests before discarding the original workspace. With authorization, publish child changes first, then update the parent gitlinks and worktree pins. Never include credentials, profiles, private configuration or raw logs in the handoff.

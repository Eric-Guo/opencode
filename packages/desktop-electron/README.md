# OpenCode Desktop

Electron runs alongside the Rune workspace in `packages/desktop`. Run `bun run dev:desktop-electron` from the repository root to start Electron.

The customized build needs the 7777, desktop-tab and nexus-runtime submodules. Keep plm-meeting and nexus-ui as local checkouts under packages, and initialize the root `resources/thape-config` submodule. Run `bun install` at the repository root after preparing these checkouts.

## Testing the native CLI on macOS

Run the usual build from the repository root on a Mac with the [native CLI toolchain](../cli-rs/README.md) installed.

```bash
bun install && bun turbo build && cd packages/desktop-electron && bun run build && bun run pack
```

On Apple Silicon, `pack` bundles `opencode-native` for local `dev` packages and for packages built from `eric_dev` on any channel. For a detached checkout, pass `OPENCODE_BUILD_BRANCH=eric_dev` to both `build` and `pack`. Electron and GUI plugins invoke the Rust CLI for service commands. Rust handles configuration and delegates `serve --service` to the staged Node executable. Seeing Node as the long-running server is expected. The `dev` package uses `service-eric_dev.json`; `prod` and `beta` share `service.json`. The system CLI installation still uses the self-contained Node binary.

Quit any other running SigmaAgents instance before opening the new app. From `packages/desktop-electron`, run the following commands to check the same service after the window opens.

```bash
app="$PWD/dist/mac-arm64/SigmaAgents.app"
open "$app"
resources="$app/Contents/Resources"
OPENCODE_CHANNEL=dev OPENCODE_TS_BIN="$resources/opencode-cli" "$resources/opencode-native" service status
```

Use `session list` in place of `service status` to compare the terminal and desktop histories, or omit the subcommand to open the Rust TUI. Use `OPENCODE_CHANNEL=latest` for a production package or `OPENCODE_CHANNEL=beta` for a beta package. For a Node-only comparison, run `OPENCODE_DESKTOP_CLI=node bun run pack` against the same build. Cross-packaged macOS builds, supplied CLI distributions (`OPENCODE_CLI_DIST`), and `bun dev` retain their existing launch paths.

## Testing the native CLI on Windows x64

On `eric_dev`, run `bun run build`, `bun run build:windows-cli`, then `bun run pack` from `packages/desktop-electron` on a Windows x64 host with the Rust and MSVC toolchains installed. The unpacked app and the installer made from it include `opencode-native.exe` alongside the Node server. Other architectures are unchanged.

From `packages/desktop-electron` in PowerShell, run:

```powershell
$resources = (Resolve-Path ../../dist/desktop/app/resources).Path
$env:OPENCODE_CHANNEL = 'dev' # Use 'latest' for a production package or 'beta' for beta.
$env:OPENCODE_TS_BIN = "$resources\opencode-cli.exe"
& "$resources\opencode-native.exe" service status
```

Omit `service status` to open the Rust TUI.

On macOS, install LLVM and cargo-xwin once, then add the MSVC target to the Rust toolchain pinned by the CLI workspace. Run these commands from `packages/desktop-electron` with rustup installed and Cargo's bin directory on PATH.

```bash
brew install llvm
cargo install --locked cargo-xwin
(cd ../cli-rs && rustup target add x86_64-pc-windows-msvc)
```

On `eric_dev`, `OPENCODE_TARGET=windows-x64 bun run build:windows-cli` cross-compiles the Rust CLI with the Node server's build version and the Windows OpenTUI library. The first build downloads the Windows SDK and MSVC runtime. Run this step after each desktop build or Rust CLI change. Both Windows pack commands reuse the built files without invoking Cargo. The NSIS step checks both x64 executables in the supplied app before packaging it.

To supply a prebuilt binary instead, set `OPENCODE_DESKTOP_NATIVE_CLI` to its absolute path for `build:windows-cli` and install Wine for the version check. Use the same `OPENCODE_VERSION` for the prebuilt binary and desktop build. For a Node-only package, set `OPENCODE_DESKTOP_CLI=node` for the CLI build and both pack commands.

## Development

```bash
bun install
bun dev
```

Development builds the CLI's Node bundle from source and runs the isolated background service with Node.
Install Node 26.15.1 or newer; set `NODE_BIN` to select a specific Node executable. Bun runs the build scripts.
The CLI bundle is rebuilt on each `bun run dev` invocation, while the desktop renderer keeps hot reload.

The host defaults to the base desktop. To start the SigmaAgents tab shell, run this from `packages/desktop-electron`:

```bash
OPENCODE_DESKTOP_EXTENSION=../desktop-tab bun run dev
```

Alternatively, run `bun run dev` from `packages/desktop-tab`; its script selects the extension automatically. Development rebuilds from source, so a previous extension-enabled build does not select the extension for a later `dev` command. An environment variable prefixed to one command applies only to that command.

With an extension selected, `dev` runs its manifest's optional `builds` scripts and copies its assets into
`out/renderer` before starting Electron. Local tabs without their own development server therefore use freshly built
bundles. For renderer hot reload, run each renderer's dev server and set its tab-specific renderer URL.

## Build

`bun run build` prepares `resources/` (icons and metainfo) and builds the app into `out/`. It selects an adjacent
`desktop-tab` checkout automatically; set `OPENCODE_DESKTOP_EXTENSION=none` to build the base desktop instead.
`bun run pack` then packages it, unsigned, into `dist/desktop/` at the repository root: a `.app` tarball on macOS,
the unpacked app on Windows, and AppImage/deb/rpm on Linux. The release workflow signs and notarizes afterwards.

```bash
bun run build && bun run pack
```

Desktop Tab's `rendererConfig` adds the rail, 7777, PLM Meeting and Nexus UI to the Electron renderer build.
Vite compiles their source entries together and shares chunks and assets. Development also prepares the
combined renderer for local tabs that have no development server. No separate agent build is required.

Build the Windows x64 installer on `eric_dev` from the repository root.

```bash
export OPENCODE_DESKTOP_EXTENSION="<repo-root>/packages/desktop-tab"
cd "<repo-root>/packages/desktop-electron"
OPENCODE_TARGET=windows-x64 bun run build && \
OPENCODE_TARGET=windows-x64 bun run build:windows-cli && \
OPENCODE_TARGET=windows-x64 bun run pack && \
OPENCODE_TARGET=windows-x64 OPENCODE_DESKTOP_APP="$PWD/../../dist/desktop/app" bun run pack
```

See [Adding another Sigma agent](../desktop-tab/README.md#adding-another-sigma-agent) for shared build registration,
tab configuration, and release checks. Keep new bundled agent assets in the common `assets/` directory.

See [EXTENSIONS.md](./EXTENSIONS.md) for the optional desktop extension API and the separate `packages/desktop-tab` checkout's [README](../desktop-tab/README.md) for renderer prerequisites. To build and package the SigmaAgents tab shell for macOS, run these commands from `packages/desktop-electron`, keeping the extension setting on both commands:

```bash
OPENCODE_DESKTOP_EXTENSION=../desktop-tab bun run build
OPENCODE_DESKTOP_EXTENSION=../desktop-tab bun run pack
```

Set `OPENCODE_TARGET` for the desired platform and architecture. Packaging consumes the current `out` directory, so build with the extension selected before packaging; setting the variable only on the packaging command does not rebuild a base desktop bundle into the tab version.

SigmaAgents ships from `eric_dev` with `OPENCODE_CHANNEL=dev`. Keep one generated dev version for the Electron bundle, CLI, service and Lite. Follow the [SigmaAgents packaging instructions](../../script/sigma-lite.md#normal-sigmaagents-release) for the paired Windows x64 and Apple Silicon builds, including native dependencies and signing order.

Both read the same environment as every other release package:

| Variable           | Meaning                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `OPENCODE_CHANNEL` | `dev` (default), `beta`, or `latest`/`prod`. Picks the app identity and icons.                                  |
| `OPENCODE_VERSION` | Version stamped into the app and its packages.                                                                  |
| `OPENCODE_TARGET`  | `darwin-arm64`, `darwin-x64`, `windows-arm64`, `windows-x64`, `linux-x64`, `linux-arm64`. Defaults to the host. |

Builds from `eric_dev` enable `experimental.nexus_runtime` and `experimental.kimi_weekly_quota_retry` by default, including production packages. The build reads the source branch from the checkout or CI. When building an `eric_dev` release from a detached tag, set `OPENCODE_BUILD_BRANCH=eric_dev` for the build. Users can disable either flag in their service configuration or through `OPENCODE_FLAGS`.

All channels build the embedded server sidecar from source, along with its assets.
The sidecar and its assets are included under `out/main` in the app archive. A separate CLI distribution is not required.

`bun dev` builds the Node CLI from source and starts the development renderer with the dev app identity.

## Beta channel

Every push to the `beta` branch publishes OpenCode Beta (`ai.opencode.desktop.beta`) as version `0.0.0-beta-<run>` to
the `beta` update channel. Beta publishes only the desktop app; the CLI and SDK packages ship
from `dev`. Install it from `https://opencode.ai/update/api/beta/desktop/opencode/<asset>`, for example
`opencode-desktop-mac-arm64.dmg` or `opencode-desktop-win-x64.exe`. Installed builds update in place on every platform.

## Startup benchmark

`perf/startup.bench.ts` times a launch with [strobe](https://github.com/anomalyco/strobe), from process spawn to what a
person waits for, in pairs of launches of two builds with an interval per case. Every launch runs in a private home
(its own `%APPDATA%`, XDG folders, database, config and service registration, the developer's `OPENCODE_*`, `OTEL_*`
and `SENTRY_*` environment removed), so it never touches the developer's app, profile or live service.

| Case                            | Launch                                                                              | Ends on      |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------ |
| launch to Home                  | Profile kept from earlier launches; the service already runs, from the bundled CLI. | Home         |
| launch to a restored tab        | Profile kept; the first launch's onboarding draft is restored.                      | The composer |
| launch to Home, service stopped | Profile kept; the desktop spawns its service.                                       | Home         |
| first launch                    | No profile or GPU shader caches: right after an install, onboarding opens a draft.  | The composer |
| dev start to Home               | `bun dev:desktop` with Vite's caches and `out` deleted.                             | Home         |

```bash
# A returning user's launches of two packaged builds (pack each with OPENCODE_CHANNEL=beta or prod), or two installed
# channels.
strobe bench perf/startup.bench.ts --target desktop --base exe:<old>/OpenCode.exe --head exe:<new>/OpenCode.exe
strobe bench perf/startup.bench.ts --target desktop --base app:opencode --head app:opencode-beta

# The first launch after an install.
strobe bench perf/startup.bench.ts --target install --base app:opencode --head app:opencode-beta

# The dev loop's cold start, dev against this checkout.
strobe bench perf/startup.bench.ts --target dev --base origin/dev --head .
```

strobe runs on Windows, macOS and Linux. Windows measures the most; on macOS a packaged launch needs a build whose bundle
id this account has never run (`packages/thape-web/app/perf/README.md` lists what each OS gives).

Besides `launch.ready`, each launch reports its milestones as `launch.<name>` in ms since spawn: the main process's own
marks from its log (`entry`, `electron`, `window`, `served`, `bundle`, `logging`, `storage`, `init`, `layers`,
`visible`, `service.starting`, `service.ready`; `src/main/lifecycle/marks.ts`), or each step of the dev command's
output. `launch.painted` and `launch.settled` are when the window's pixels first and last changed, `cpu.work` is the CPU
every process used until ready, and `launch.node.*` is Node's bootstrap timing in builds that accept `--inspect`. The
first launch of each build is discarded, because a new binary pays the antivirus scan. The packaged
returning-user cases keep the GPU shader caches their build compiled in earlier launches, as a person's machine has
them; `first launch` starts each launch without them. `--why always` adds a profiled
launch per build: the main process and the renderer, both from their first statement.

A packaged beta or prod build registers itself as the `opencode://` handler when it starts, even from the bench; the
installed app takes the registration back on its next launch. Those channels run with `HTTPS_PROXY` pointed at a
closed port (`--offline` forces it for dev) so the updater's first check fails fast instead of reaching GitHub.

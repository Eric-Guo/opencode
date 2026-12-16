# Optional desktop extensions

Select a trusted build-time extension with `OPENCODE_DESKTOP_EXTENSION=../desktop-tab` when running commands from `packages/desktop-electron`. Development defaults to the base desktop when the variable is omitted. Production builds select an adjacent `desktop-tab` checkout automatically; set the variable to `none` (or an empty value) to build the base desktop. This is a distribution composition seam, not a runtime marketplace or an untrusted plugin loader.

For the SigmaAgents tab shell, select the extension on each host command:

```sh
OPENCODE_DESKTOP_EXTENSION=../desktop-tab bun run dev
OPENCODE_DESKTOP_EXTENSION=../desktop-tab bun run build
OPENCODE_DESKTOP_EXTENSION=../desktop-tab bun run pack
```

An environment variable prefixed to one command does not persist to later commands; exporting it once in your shell applies it to subsequent build and packaging commands. `dev` rebuilds from source and does not reuse a previous build's extension selection. The `packages/desktop-tab` development and `build:extension` scripts set this variable automatically and delegate preparation to the host. Keep the same selection on packaging commands, using `pack` with `OPENCODE_TARGET` for the desired platform and architecture. Packaging uses the current `out` directory without rebuilding it, so it must follow an extension-enabled build.

The checkout supplies a `desktop-extension.json` manifest with `apiVersion: 1`, `main`, `preload`, `renderer`, `preloads` (entry name to source path), and `assets` (output-relative path to source path). An optional `builds` map associates project directories with package scripts. All source and project paths are relative to the manifest directory. Both `bun run build` and `bun dev` run those scripts in order on every invocation, inheriting the caller's environment, and stop on failure. Production builds prepare them before loading the Electron Vite configuration, so their output need not exist yet. Development also copies the assets into `out/renderer` before launching Electron, including directory assets used by local tabs without a development server. Renderer files are also served during development, and assets are copied during builds. Electron's packager consumes only the resulting output.

The public type-only API is exported as `@opencode/desktop/extension` from `src/extension.ts`. The main module exports a `DesktopExtension`; the renderer module exports a `DesktopRendererExtension`; the preload module installs the extension's own limited bridge.

The optional `environment` hook runs after loading the user's shell environment and receives the resolved desktop resources directory. SigmaAgents supplies the bundled `thape-config` through `OPENCODE_CONFIG_DEFAULTS_DIR`. Standard user configuration, an explicit custom `OPENCODE_CONFIG_DIR` and project configuration can override distribution defaults. The SigmaAgents settings plugin writes user preferences to the standard user configuration. The packager excludes the root `thape-config/AGENTS.md`, which contains repository maintenance instructions. The host calls initialization after the desktop environment and Electron are ready, before service discovery. Optional service CORS contributions apply only during initial service discovery.

A window extension returns its primary content, active content accessor, optional native content root, disposal, and optional permanent-close cleanup. `createRenderer` records the extension's HTML and development URL; the returned primary renderer loads after the host installs window readiness listeners, regardless of its ID. Other renderers load automatically. Native browser panes use the returned content root so their bounds and visibility follow the primary tab. The host continues to own recovery, native window controls, main-renderer IPC, state storage, and shutdown. Window state is retained during application quit.

The optional `beforeQuit` hook runs for the renderer's explicit quit request and can await the host's `stopService()` callback. Desktop Tab uses it for the account dialog's exit action so the next launch starts the service with the saved credentials. The base desktop leaves its background service running. Normal application quit retains its existing lifecycle and does not invoke this hook.

Extensions create trusted bundled renderers through `createRenderer`; only these receive the normal desktop RPC bridge. External contents use `trackContents` for window ownership without receiving that bridge. Extension IPC handlers are registered and disposed centrally by `src/main/ipc.ts`. Extensions must validate their own sender, frame, origin, and payload boundaries; registration does not grant every renderer access.

Initialization can carry extension-owned fields while the normal sidecar boundary still omits the Basic credential. The legacy `AppGetCybrosCurrentUser` RPC is a compatibility forwarder for existing 7777 builds; its implementation lives in the optional extension. The generic account dialog and navigation/menu surfaces remain host-owned.

For SigmaAgents, the manifest's `rendererConfig` points to `renderer.vite.ts`. The host merges this configuration into the Electron renderer build so the rail, 7777, PLM Meeting and Nexus UI share chunks and assets. Development prepares the same combined renderer for local tabs without development servers. The rail uses `createPanel` with an isolated preload. The SigmaAgents settings page uses the host's bundled GUI plugin hooks.

Direct `electron-vite build` commands include these renderer entries but skip the host's sidecar and resource preparation. Follow [Adding another Sigma agent](../desktop-tab/README.md#adding-another-sigma-agent) to register a renderer and configure its tab.

The SigmaAgents implementation is maintained in the separate sibling checkout `packages/desktop-tab`. See that repository's README for configuration and distribution commands. Generic navigation/history menus, trusted-renderer ownership, recovery, native appearance, CLI CORS configuration, and reconnect behavior remain in their owning packages. The legacy account RPC is retained only for wire compatibility. Pre-existing THAPE branding/resource packaging and the desktop's core SSO bootstrap remain outside this extraction; the bootstrap supplies provider environment values before service discovery and also serves CLI consumers.

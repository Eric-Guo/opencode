// SAFETY: These type-only, versioned plugin hooks intentionally carry plugin-owned payloads.
// Each plugin validates its own input and result; the host cannot prescribe a schema for them.
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type */
import type { Entry } from "@opencode/plugin/gui/host"
import type { BrowserWindow, ContextMenuParams, IpcMainInvokeEvent, WebContents, WebContentsView, View } from "electron"

/** Versioned, type-only contract. Extensions must not import desktop internals. */
export type DesktopExtensionStore = {
  get(name: string, key: string): string | null
  set(name: string, key: string, value: string): void
  clear(name: string): void
}

export type DesktopProxySettings = { mode: "default" | "direct" } | { mode: "manual"; url: string; bypass: string }

export type DesktopProxyStatus = {
  settings: DesktopProxySettings
  restartRequired: boolean
}

export type DesktopProxyResult = { ok: true; value: DesktopProxyStatus } | { ok: false; error: "invalid" | "storage" }

export type DesktopProxyHost = {
  get(): Promise<DesktopProxyStatus>
  /** The host validates the settings renderer's untrusted payload. */
  set(settings: unknown): Promise<DesktopProxyResult>
  restart(): void
}

/** Main-process capabilities shared by extension IPC and bundled GUI plugins. */
export type DesktopExtensionServices = {
  /** Main only. A managed relay authenticates the calling process instead of accepting a service password. */
  connection(): Promise<{ url: string; password: string | null; managedRelay?: true }>
  /** Desktop-wide proxy preferences and restart flow, when supported by the host. */
  proxy?: DesktopProxyHost
}

/** Resolved, non-secret appearance data for isolated bundled panels. */
export type DesktopPanelPresentation = {
  mode: "light" | "dark"
  locale: string
  motion?: "reduce" | "full"
  direction: "ltr" | "rtl"
  variables: Readonly<Record<string, string>>
  stylesheets: readonly string[]
}

export type DesktopWindowHost = {
  /** Current managed service credentials, resolved only in main. */
  connection?: DesktopExtensionServices["connection"]
  /** Follows this window's primary renderer without granting a panel its RPC bridge. */
  presentation?: {
    get(): DesktopPanelPresentation | undefined
    subscribe(listener: (value: DesktopPanelPresentation) => void): () => void
  }
  window: BrowserWindow
  id: string
  preloadRoot: string
  storage: DesktopExtensionStore
  createRenderer(options: { id: string; html: string; devURL?: string | false; devHtml?: string }): WebContentsView
  /** Isolated bundled shell UI: narrow preload, no desktop RPC or service credential injection. */
  createPanel?(options: { id: string; html: string; preload: string }): WebContentsView
  trackContents(contents: WebContents): void
  /** Apply the launch's network settings before navigating an external view. */
  prepareNetwork?(contents: WebContents): Promise<void>
  load(contents: WebContents, html: string): Promise<void>
  /** Save an image with the host's native dialog and inline-image file writer. */
  saveImageAs?(
    contents: WebContents,
    url: string,
    context?: Pick<ContextMenuParams, "x" | "y" | "frame">,
  ): Promise<void>
  openExternal(url: string): void
  command(id: string): void
  setControlColor(color?: string): void
  log(message: string, error?: unknown): void
}

export type DesktopWindowExtension = {
  primary: WebContents
  /** Native content such as browser panes uses this root so it follows shell bounds and visibility. */
  contentView?: View
  active(): WebContents
  dispose(): void
  /** Called only when the window is permanently closed, never on application quit. */
  forget?(): void
}

export type DesktopExtension = {
  apiVersion: 1
  /** Apply distribution defaults after the user's shell environment has been loaded. */
  environment?(host: { resourcesPath: string }): void
  /** Return only the verified display identity, never a service or SSO credential. */
  initialize?(account?: () => { chinese_name: string; clerk_code: string }): Promise<void>
  beforeQuit?(host: { stopService(): Promise<void> }): Promise<void>
  serviceCors?(): string[]
  request?(contents: WebContents, method: string, input?: unknown): Promise<unknown>
  rendererData?(contents: WebContents): Record<string, unknown>
  createWindow?(host: DesktopWindowHost): DesktopWindowExtension
  /** Bundled main plugins. IDs must be unique across built-ins and this extension; entries load lazily. */
  plugins?(host: DesktopExtensionServices): readonly Entry[]
  ipc?(host: DesktopExtensionServices): Record<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>
}

export type DesktopRendererExtension = {
  /** GUI contributions bundled with this distribution, mounted by the app plugin host. */
  plugins?: readonly Entry[]
  setup?(host: { showLogin(onLogin: (credentials: { username: string; password: string }) => Promise<void>): void }): {
    command(id: string): boolean
  }
}

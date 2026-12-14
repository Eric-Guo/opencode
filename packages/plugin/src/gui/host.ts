/**
 * Host-internal contract between the renderer host (packages/thape-web/app) and the main host (packages/desktop-electron).
 * Plugins never use this directly; they use Ipc tokens.
 * Payloads are structured-clone values already encoded with the Ipc's schemas. The `ipc` fields name an Ipc by id.
 */

import { OpenCode, type OpenCodeClient } from "@opencode/client/promise"
import type { BuiltinStoreDeclaration } from "./builtin.js"
import type { Cleanup, OS } from "./core.js"
import type { Declarations } from "./declarations.js"

export { Scope } from "./scope.js"

export { DrawerContext, LifetimeContext, liveAccessor, PanelContext, PluginContext } from "./internal.js"

let unavailable: OpenCodeClient | undefined

/** Bundled entries have no associated server. Their SDK client rejects every call. */
export function unavailableClient() {
  return (unavailable ??= OpenCode.make({
    baseUrl: "http://unavailable.invalid/",
    fetch: Object.assign(() => Promise.reject(new Error("Bundled plugins have no associated server")), {
      preconnect() {},
    }),
  }))
}

/** A bundled plugin with its declarations and lazy main and renderer entries. */
export interface Entry extends Declarations {
  /** Window state, as `Declarations.stores`; a built-in's stores may name older homes in `builtinFrom`. */
  readonly stores?: Readonly<Record<string, BuiltinStoreDeclaration>>
  /**
   * The bundled id prefixes commands (`<id>.<command>`), panel keys (`<id>:<tab>`), stored keys
   * (`plugin.<id>.<key>`), and contract and Ipc ids (`<id>` or `<id>.<name>`). The plugin reads it as `ctx.id`.
   */
  readonly id: string
  /** Loads the window setup (`Plugin.Setup<typeof definition>`). */
  readonly windowEntry?: () => Promise<{
    /** The window setup. */
    readonly default: (ctx: never) => Cleanup | void
  }>
  /** Loads the main setup (`Plugin.MainSetup<typeof definition>`). */
  readonly mainEntry?: () => Promise<{
    /** The main setup. */
    readonly default: (ctx: never) => Cleanup | void | Promise<Cleanup | void>
  }>
}

/**
 * Composes the app's built-in plugins for one process, the way the host lists them: each built-in's `Plugin.define`
 * declarations plus the entries the host loads lazily (`windowEntry`, `mainEntry`), under its id.
 *
 * @param entries - Every built-in of one process, by id, in the order the host lists them.
 * @returns The entries, each with its id.
 *
 * @example
 * ```ts
 * export const builtins = compose({ pairing: { ...pairing, mainEntry: () => import("./pairing/main") }, review })
 * ```
 */
export function compose(entries: Readonly<Record<string, Omit<Entry, "id">>>): Entry[] {
  return Object.entries(entries).map(([id, entry]) => ({ ...entry, id }))
}

/**
 * Whether a plugin runs on this system: it lists no OS, or lists this one. On the web, where no OS is known, only a
 * plugin that lists none runs. Both hosts apply it to built-ins and plugins alike.
 *
 * @param declarations - The plugin's declared `os`.
 * @param os - This system, or undefined on the web.
 * @returns True when the plugin runs here.
 */
export function runsOn(declarations: Pick<Declarations, "os">, os: OS | undefined) {
  return !declarations.os || (!!os && declarations.os.includes(os))
}

/**
 * The app-wide name of an icon a plugin declared, `<plugin id>:<name>`, which `ctx.icons` gives the plugin as a
 * `PluginIconName`. Drafts, sent messages and stored layouts keep the name, so the format never changes. No name in
 * the app's icon catalog holds a colon.
 *
 * @param plugin - The plugin's id.
 * @param name - The icon's name in the plugin's `icons`.
 * @returns The name the app's icon component draws the artwork under.
 */
export function pluginIconName(plugin: string, name: string) {
  return `${plugin}:${name}` as const
}

/** One explicit desktop enable-state row. An absent row means there is no setting under that id. */
export interface EnableState {
  /** The plugin id the user saved a setting under. */
  readonly id: string
  /** The saved setting: true enables the plugin; false disables it. */
  readonly enabled: boolean
}

/**
 * Resolves desktop enable state. A built-in always runs, whatever row is saved under its id; any other plugin follows
 * the row saved under its id, or is enabled when there is none. Both hosts use this rule, including a window's preload
 * snapshot.
 *
 * @param plugin - The plugin, and whether it ships with the app.
 * @param state - Explicit saved rows, or the manager's resolved list.
 * @returns Whether the plugin is enabled.
 */
export function pluginEnabled(
  plugin: {
    /** The plugin's id. */
    readonly id: string
    /** Ships with the app. */
    readonly builtin: boolean
  },
  state: readonly EnableState[],
) {
  if (plugin.builtin) return true

  return state.find((item) => item.id === plugin.id)?.enabled ?? true
}

/** Where an embed sits in its window, as the renderer measured it. */
export interface BridgeLayout {
  /** The embed should be on screen. */
  readonly visible: boolean
  /** Its box in window pixels; absent while it is not laid out. */
  readonly bounds?: {
    /** Left edge. */
    readonly x: number
    /** Top edge. */
    readonly y: number
    /** Width. */
    readonly width: number
    /** Height. */
    readonly height: number
  }
  /** Visible portion of `bounds`, in the same window DIPs. Omit to show the full surface; an empty clip hides it. */
  readonly clip?: NonNullable<BridgeLayout["bounds"]>
  /** The window's content size the bounds were measured against. */
  readonly viewport?: {
    /** Content width in window pixels. */
    readonly width: number
    /** Content height in window pixels. */
    readonly height: number
  }
  /** RGBA of the backdrop the rounded corners show. */
  readonly background?: readonly [number, number, number, number]
  /** Radius of the bottom corners. */
  readonly radius?: number
  /** The rounded card's hairline ring, which the corner masks would otherwise paint over. */
  readonly border?: {
    /** RGBA of the ring. */
    readonly color: readonly [number, number, number, number]
    /** Ring width in window pixels. */
    readonly width: number
  }
}

/** A bundled GUI plugin as listed by the main process. */
export interface Installed {
  /** The plugin's id. */
  readonly id: string
  /** Ships with the app. */
  readonly builtin: boolean
  /** The user has it enabled. */
  readonly enabled: boolean
  /** Why its main entry failed, if it did. */
  readonly error?: string
}

/**
 * A message main pushes to a window.
 * - `state`: an Ipc's new state for this window.
 * - `event`: an Ipc event.
 * - `available`: an Ipc's provider came or went.
 * - `installed`: the installed list changed.
 * - `focus`: the window gained or lost focus.
 * - `menubarItems`: the native menu's plugin items changed.
 */
export type BridgeMessage =
  | {
      /** An Ipc's new state. */
      readonly type: "state"
      /** The Ipc's id. */
      readonly ipc: string
      /** The encoded state. */
      readonly state: unknown
    }
  | {
      /** An Ipc event. */
      readonly type: "event"
      /** The Ipc's id. */
      readonly ipc: string
      /** The event's name. */
      readonly name: string
      /** The encoded data. */
      readonly data: unknown
    }
  | {
      /** An Ipc's provider came or went. */
      readonly type: "available"
      /** The Ipc's id. */
      readonly ipc: string
      /** It is provided now. */
      readonly available: boolean
    }
  | {
      /** The installed list changed. */
      readonly type: "installed"
      /** The new list. */
      readonly list: readonly Installed[]
    }
  | {
      /** The window gained or lost focus; focus inside one of its embeds counts as the window's. */
      readonly type: "focus"
      /** The window is focused now. */
      readonly focused: boolean
    }
  | {
      /** The native menu's plugin items changed. */
      readonly type: "menubarItems"
      /** The new items. */
      readonly items: readonly BridgeMenubarItem[]
    }

/** A `MenubarItem` as main publishes it to windows that draw their own menu. */
export interface BridgeMenubarItem {
  /** The menu it goes in. */
  readonly menu: string
  /** `${plugin}.${id}`. */
  readonly id: string
  /** The label. */
  readonly label: string
  /** The item it follows. */
  readonly after?: string
  /** The item is enabled now. */
  readonly enabled: boolean
}

/** What the desktop preload exposes to the renderer host; undefined on the web. */
export interface Bridge {
  /** The app runs packaged, as main's `App.packaged` says; the window's `App` reports the same. */
  readonly packaged: boolean
  /**
   * Calls an Ipc method.
   *
   * @param input - The Ipc, the method and the encoded input.
   * @param signal - Aborts the call.
   * @returns The encoded output.
   */
  // SAFETY: the reply is the method's output as its schema encoded it; the renderer host decodes it with that schema.
  /* oxlint-disable anti-slop/no-unknown-returns -- see SAFETY above */
  call(
    input: {
      /** The Ipc's id. */
      readonly ipc: string
      /** The method's name. */
      readonly method: string
      /** The encoded input. */
      readonly input: unknown
    },
    signal?: AbortSignal,
  ): Promise<unknown>
  /* oxlint-enable anti-slop/no-unknown-returns */
  /**
   * Starts state sync for this window. Resolves with the current availability and state.
   *
   * @param ipc - The Ipc's id.
   */
  subscribe(ipc: string): Promise<{
    /** The Ipc is provided. */
    readonly available: boolean
    /** Its encoded state for this window. */
    readonly state?: unknown
  }>
  /**
   * Listens to every message main pushes.
   *
   * @param listener - Receives each message.
   * @returns Removes the listener.
   */
  on(listener: (message: BridgeMessage) => void): () => void
  /**
   * Lays out an embed, or hides it without a layout.
   *
   * @param id - The embed's id.
   * @param layout - Where it goes.
   */
  embed(id: string, layout?: BridgeLayout): void
  /**
   * A JPEG still of an embed.
   *
   * @param id - The embed's id.
   */
  capture(id: string): Promise<Uint8Array | undefined>
  /**
   * Runs a native menubar item from the in-app (Windows) menu.
   *
   * @param id - `${plugin}.${id}`.
   */
  runMenubarItem(id: string): void
  /**
   * Tells main the current server endpoints so `ServerEndpoints.get(id)` can resolve them.
   *
   * @param servers - The window's servers.
   */
  configure(
    servers: readonly {
      /** The server's id. */
      readonly id: string
      /** Its base URL. */
      readonly url: string
      /** The HTTP basic password; the user name is always `opencode`. */
      readonly password?: string
    }[],
  ): void
  /** The plugin manager. */
  readonly manager: {
    /**
     * Explicit enable-state rows from the existing preload startup reply. Undefined (or an omitted promise) means
     * unknown: activation waits for `list()` or a live list, never assumes all are enabled. An empty list is
     * authoritative: no saved settings. A rejected promise also falls back to the manager list. When `list()` fails
     * too, or neither answers in time, only built-ins run until main answers or pushes a live list.
     */
    readonly initial?: Promise<readonly EnableState[] | undefined>
    /** The installed plugins, built-ins included. */
    list(): Promise<readonly Installed[]>
    /**
     * Enables a plugin.
     *
     * @param id - The plugin's id.
     */
    enable(id: string): Promise<void>
    /**
     * Disables a plugin.
     *
     * @param id - The plugin's id.
     */
    disable(id: string): Promise<void>
    /**
     * Reloads a plugin's main entry; a failed reload keeps the last good revision.
     *
     * @param id - The plugin's id.
     */
    reload(id: string): Promise<void>
  }
}

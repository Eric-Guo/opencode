export * as Ipc from "./ipc"

import { app, BrowserWindow, ipcMain, MessageChannelMain, powerMonitor } from "electron"
import type { WebContents } from "electron"
import { Effect, Layer } from "effect"
import { RpcServer } from "effect/rpc"
import { DesktopRpcs } from "../shared/ipc-rpc"
import { SystemResumed } from "../shared/ipc-rpc/events"
import { DragCancelEvent, IpcTransportPort } from "../shared/ipc-transport"
import { Plugins } from "./plugin"
import { DesktopFiles, openExternalURL } from "./files"
import { appHandlers } from "./ipc-handlers/app"
import { eventHandlers } from "./ipc-handlers/events"
import { pluginHandlers } from "./ipc-handlers/plugins"
import { fileHandlers } from "./ipc-handlers/files"
import { menuHandlers } from "./ipc-handlers/menu"
import { storageHandlers } from "./ipc-handlers/storage"
import { windowHandlers } from "./ipc-handlers/window"
import { IpcPortHandoff, IpcServerProtocolLive } from "./ipc-transport"
import { ApplicationLifecycle } from "./lifecycle"
import { createCliInstaller } from "./native/install-cli"
import { createLiteMenuItem } from "./native/lite"
import { createMenu, disposeMenu, refreshMenu } from "./native/menu"
import { onNativeTranslations } from "./native/translations"
import { emitIpcEvent } from "./ipc-events"
import { DesktopCli } from "./service/desktop-cli"
import { setStorageSnapshotObserver } from "./storage/snapshot"
import { isRendererUrl } from "./windows/scheme"
import { receivesPluginPort } from "./windows/security"
import { extensionServices } from "./extension-services"
import extension from "#desktop-main-extension"
import {
  getNavigationHistory,
  getLastFocusedWindow,
  getRendererWindows,
  getWindowFromWebContents,
  getPrimaryWebContents,
  goToNavigationHistory,
  subscribeNavigationHistory,
  subscribeWebContents,
} from "./windows"

const services = Layer.mergeAll(DesktopFiles.layer, Plugins.layer)

const handlers = Layer.mergeAll(
  appHandlers,
  storageHandlers,
  fileHandlers,
  windowHandlers,
  menuHandlers,
  eventHandlers,
  pluginHandlers,
)

export const layer = RpcServer.layer(DesktopRpcs, { disableFatalDefects: true }).pipe(
  Layer.provide(handlers),
  Layer.provideMerge(IpcServerProtocolLive),
  Layer.provideMerge(services),
)

export const registerIpcHandlers = Effect.gen(function* () {
  const handoff = yield* IpcPortHandoff
  const lifecycle = yield* ApplicationLifecycle.Service
  const desktopCli = yield* DesktopCli.Service
  const host = yield* extensionServices
  const runFork = Effect.runForkWith(yield* Effect.context())
  const root = process.env.SIGMA_LITE_ROOT
  const managed = root ? yield* Effect.promise(() => import("./lifecycle/employee")) : undefined

  const menu = {
    commandWindow: () => BrowserWindow.getFocusedWindow() ?? getLastFocusedWindow(),
    lite:
      root &&
      managed &&
      (process.platform === "darwin" || process.platform === "win32") &&
      app.isPackaged &&
      import.meta.env.OPENCODE_SIGMA_MANAGED
        ? createLiteMenuItem(managed.managedConnection().current, root)
        : undefined,
    installCli: yield* createCliInstaller(desktopCli),
    createWindow: lifecycle.createWindow,
    openExternal: (url: string) => runFork(openExternalURL(url)),
    relaunch: lifecycle.relaunch,
    getHistory: () => getNavigationHistory(getLastFocusedWindow()),
    goToHistory: (index: number) => goToNavigationHistory(getLastFocusedWindow(), index),
    onHistoryChange: subscribeNavigationHistory,
  }

  const wire = (contents: WebContents) => {
    contents.on("before-input-event", (_event, input) => {
      // Ctrl+R renames the session and Ctrl+Shift+R toggles review in the renderer,
      // so the default menu's Reload and Force Reload must not take them.
      contents.setIgnoreMenuShortcuts(
        input.control && !input.meta && !input.alt && input.key.toLowerCase() === "r",
      )

      if (input.type !== "keyDown" || input.key !== "Escape") return
      contents.send(DragCancelEvent)
    })

    // The check on each call (`caller` in ipc-handlers/plugins.ts) then names the window this document belongs to.
    const post = () => {
      if (!receivesPluginPort(contents)) return
      const channel = new MessageChannelMain()
      handoff.bind(contents, channel.port1)
      contents.postMessage(IpcTransportPort, null, [channel.port2])
    }

    // A committed document replaces the bound one; its events wait for the port posted when it loads.
    contents.on("did-navigate", (_event, url) => {
      if (isRendererUrl(url)) handoff.prepare(contents)
    })
    contents.on("did-finish-load", post)
    // The first window starts loading before the layers exist and may already be done.

    if (!contents.isLoading() && contents.getURL()) post()
  }

  const stopSnapshots = setStorageSnapshotObserver(handoff.prepare)
  yield* Effect.addFinalizer(() => Effect.sync(stopSnapshots))
  // A language the renderer pushes rebuilds the menu once it is installed.
  const stopTranslations = onNativeTranslations(refreshMenu)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopTranslations()
      disposeMenu()
    }),
  )

  // A laptop that slept keeps reporting its event streams as connected until they time out, and Chromium sends no
  // `online` event when the network never dropped from its point of view.
  const resumed = () => {
    const event = new SystemResumed()
    getRendererWindows().forEach((win) => emitIpcEvent(getPrimaryWebContents(win), event))
  }

  if (process.platform === "win32") {
    powerMonitor.on("resume", resumed)
    yield* Effect.addFinalizer(() => Effect.sync(() => powerMonitor.off("resume", resumed)))
  }

  const unsubscribe = subscribeWebContents(wire)

  const handlers = extension.ipc?.(host) ?? {}

  // Keep managed sign-in away from the extension's plaintext writer.
  if (root && managed) {
    const { enroll, managedConnection, signOut } = managed

    handlers["desktop-tabs-account"] = (event, action, input) => {
      const win = getWindowFromWebContents(event.sender)

      if (
        !win ||
        event.sender !== getPrimaryWebContents(win) ||
        event.senderFrame !== event.sender.mainFrame ||
        !isRendererUrl(event.senderFrame.url)
      )
        throw new Error("Invalid account sender")

      if (action === "current-user") return null

      if (action === "sign-out") return signOut(root)

      if (action !== "sign-in") throw new Error("Invalid account request")
      const active = managedConnection()

      return enroll(root, active.adapter, input, active.current)
    }
  }

  Object.entries(handlers).forEach(([channel, handle]) => ipcMain.handle(channel, handle))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribe()
      Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel))
    }),
  )

  return {
    installMenu: () => createMenu(menu),
  }
})

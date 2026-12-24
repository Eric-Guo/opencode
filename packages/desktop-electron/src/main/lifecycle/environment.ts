import { access, unlink } from "node:fs/promises"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { app, shell } from "electron"
import { Effect, Path } from "effect"
import { APP_USER_MODEL_ID } from "../constants"
import { isCollidingDevShortcut } from "../identity"
import { DesktopPaths } from "../paths"
import { getUserShell, loadShellEnv } from "../service/shell-env"
import { registerRendererProtocol, setDockIcon, setProtocolReporter } from "../windows"
import { scoped } from "../native/logging"
import { applySpellcheck, spellcheckMenuItems } from "../native/spellcheck"
import { nativeT } from "../native/translations"
import extension from "#desktop-main-extension"
import { saveImageAs } from "../files/image"

// electron-context-menu attaches to every existing and future window, so it can load once the first
// window is up instead of holding up startup with its dependency tree.
export const installContextMenu = Effect.gen(function* () {
  const { default: contextMenu } = yield* Effect.promise(() => import("electron-context-menu"))
  contextMenu({
    showSaveImageAs: true,
    showLookUpSelection: false,
    showSearchWithGoogle: false,
    // Getters, because electron-context-menu reads the labels each time the menu opens.
    labels: {
      get cut() {
        return nativeT("desktop.menu.cut")
      },
      get copy() {
        return nativeT("desktop.menu.copy")
      },
      get paste() {
        return nativeT("desktop.menu.paste")
      },
      get selectAll() {
        return nativeT("desktop.menu.selectAll")
      },
    },
    append: (defaultActions, parameters, browserWindow) => {
      defaultActions.saveImageAs().click = () => {
        const contents = "webContents" in browserWindow ? browserWindow.webContents : browserWindow

        return saveImageAs(contents, parameters.srcURL, parameters)
      }

      return [
        ...(parameters.isEditable ? spellcheckMenuItems() : []),
        {
          label: "Debug",
          click: () => {
            if (browserWindow && "webContents" in browserWindow) browserWindow.webContents.openDevTools()
          },
        },
      ]
    },
  })
})

export const prepareApplicationEnvironment = Effect.gen(function* () {
  yield* loadSystemCertificates
})

export const preferApplicationEnvironment = Effect.gen(function* () {
  if (extension.apiVersion !== 1) throw new Error("Unsupported desktop extension API")
  const paths = yield* DesktopPaths.resolve(app.getAppPath())
  const shell = process.platform === "win32" || process.env.SIGMA_LITE_ROOT !== undefined ? null : getUserShell()
  const shellEnv = shell ? yield* loadShellEnv(shell) : null
  yield* Effect.sync(() => {
    if (!shellEnv?.XDG_STATE_HOME && !process.env.OPENCODE_DESKTOP_TEST_ROOT) delete process.env.XDG_STATE_HOME
    Object.assign(process.env, {
      ...shellEnv,
      OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
      OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
      OPENCODE_DB: process.env.OPENCODE_DB ?? shellEnv?.OPENCODE_DB ?? "opencode-eric_dev.db",
      OPENCODE_CLIENT: "desktop",
    })
    extension.environment?.({
      resourcesPath: app.isPackaged ? process.resourcesPath : paths.developmentResourcesRoot,
    })
  })
})

export const prepareDesktop = Effect.gen(function* () {
  const path = yield* Path.Path
  const paths = yield* DesktopPaths.resolve(app.getAppPath())

  if (
    app.isPackaged ||
    (!process.env.SIGMA_LITE_ROOT && process.env.OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION !== "1")
  )
    app.setAsDefaultProtocolClient("opencode")
  const runFork = Effect.runForkWith(yield* Effect.context())
  setProtocolReporter((level, message, data) =>
    runFork(scoped("protocol", level === "error" ? Effect.logError(message, data) : Effect.logWarning(message, data))),
  )
  registerRendererProtocol(paths.rendererRoot)
  setDockIcon(path, paths)
  applySpellcheck()

  if (app.isPackaged || !process.env.SIGMA_LITE_ROOT) yield* removeCollidingDevShortcut
})

// Earlier unpackaged dev runs shared `ai.opencode.desktop.dev`, so Electron's Windows toast
// activator wrote a Start Menu `Electron.lnk` that shadows the installed OpenCode Dev shortcut and
// routes notification clicks to bare `electron.exe`. Remove it if it still claims this channel's AUMID.
const removeCollidingDevShortcut = Effect.gen(function* () {
  if (process.platform !== "win32" || !app.isPackaged) return

  const path = yield* Path.Path

  const shortcutPath = path.join(
    app.getPath("appData"),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Electron.lnk",
  )

  const exists = yield* Effect.tryPromise(() => access(shortcutPath)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

  if (!exists) return

  const shortcut = yield* Effect.try(() => shell.readShortcutLink(shortcutPath)).pipe(
    Effect.orElseSucceed(() => undefined),
  )

  if (!shortcut || !isCollidingDevShortcut(shortcut, APP_USER_MODEL_ID, process.execPath)) return

  yield* Effect.tryPromise(() => unlink(shortcutPath)).pipe(
    Effect.andThen(
      Effect.logInfo("removed colliding Electron Start Menu shortcut", {
        shortcutPath,
        target: shortcut.target,
        appUserModelID: APP_USER_MODEL_ID,
      }),
    ),
    Effect.catch((error) => Effect.logWarning("failed to remove colliding Electron Start Menu shortcut", { error })),
  )
})

const loadSystemCertificates = Effect.try({
  try: () => {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  },
  catch: (error) => error,
}).pipe(Effect.catch((error) => Effect.logWarning("failed to load system certificates", { error })))

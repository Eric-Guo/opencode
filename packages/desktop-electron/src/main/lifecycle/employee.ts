import { app, BrowserWindow, dialog, ipcMain, session } from "electron"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { desktopStartupBundle } from "@opencode/app/i18n/desktop-native"
import {
  closeLegacy,
  CredentialStoreError,
  enrollment,
  logoutEnrollment,
  recoverPending,
  replaceEnrollment,
  WithdrawalError,
} from "@opencode/thape/managed"
import { DesktopAuthError, desktopEmployee } from "@opencode/thape/sso"
import { Option, Schema } from "effect"
import { APP_ID } from "../constants"
import { signInLog } from "./sign-in-log"
import {
  bindEmployee,
  finishUpgrade,
  legacyBearer,
  upgradeEligible,
  upgradeEmployee,
  verifyEntitlement,
} from "./upgrade"
import { transition, type State } from "./account-machine"
import { windowBootstrapArgument, type WindowBootstrap } from "../../shared/window-bootstrap"
import { attach, authenticationMessage, checkPreviousService, logout, staged } from "../service/managed"
import { getKeepServiceRunning, syncKeepRunning } from "../service/keep-running"
import { nativeT, setNativeTranslations } from "../native/translations"
import { registerRendererProtocol } from "../windows/protocol"

let account: State = { status: "open" }

let connection: Awaited<ReturnType<typeof attach>> | undefined

export function managedConnection() {
  if (account.status === "locked" || !connection?.current()) throw new Error("Managed desktop locked")

  return connection
}

// Only the host that claims retirement may report an outcome. Tear down every
// authenticated window immediately, even if a credential write is still draining.
function retire() {
  const previous = account
  account = transition(account, { type: "retire" })

  if (previous === account) return
  app.removeListener("before-quit", quitDuringLogin)
  BrowserWindow.getAllWindows().forEach((win) => win.destroy())

  return previous.status === "signing" ? previous.pending.catch(() => undefined) : Promise.resolve()
}

export function lockManaged(_reason?: string, withdraw?: () => Promise<void>) {
  const pending = retire()

  if (!pending) return
  void Promise.all([pending, withdraw?.().catch(recovery)]).then(([, result]) => {
    if (result) return accountWindow(result)
    app.exit(78)
  })
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Only the typed withdrawal error distinguishes these recovery states.
function recovery(error: unknown) {
  return error instanceof WithdrawalError ? ("withdrawal" as const) : ("cleanup" as const)
}

function quitDuringLogin(event: Electron.Event) {
  if (account.status !== "signing") return
  event.preventDefault()
  void retire()?.then(() => app.exit(0))
}

export async function signOut(root: string) {
  const active = managedConnection()
  const pending = retire()

  try {
    logoutEnrollment(root, active.adapter, active.enrollmentID, app.isPackaged)
    await pending

    // A cancelled add can finish after the first delete and need compensation.
    if (readdirSync(root).some((name) => name.startsWith("cleanup-"))) throw new Error("Pending credential cleanup")
  } catch (error) {
    await pending
    accountWindow(recovery(error))
    throw new Error("MANAGED_SIGN_OUT_FAILED")
  }

  accountWindow("signed-out")
}

// Authentication must never use the workspace's persistent browser session.
const request = (url: string, init: RequestInit) =>
  session.fromPartition("managed-auth").fetch(url, { ...init, credentials: "omit" })

// No renderer, stored project or account information is available before attachment.
export async function startupFailed(root: string, error?: Error) {
  signInLog(root, "startup-failed")
  console.error("Managed desktop locked. Check the service build and sign-in, then reopen.")

  if (app.isPackaged) {
    const buttons = [nativeT("desktop.auth.retry"), nativeT("desktop.recovery.action.quit")]

    if (error instanceof DesktopAuthError || error instanceof CredentialStoreError)
      buttons.push(nativeT("desktop.auth.signOut"))

    const choice = await dialog.showMessageBox({
      type: "warning",
      message: nativeT(authenticationMessage(error)),
      buttons,
      defaultId: 0,
      cancelId: 1,
    })

    // Relaunch only on an explicit choice, without replaying launch links.
    if (choice.response === 0) app.relaunch({ args: [] })

    if (choice.response === 2) {
      try {
        logout(root, path.join(process.resourcesPath, "sigma-lite"))
      } catch {
        await dialog.showMessageBox({ type: "warning", message: nativeT("desktop.auth.cleanup") })
      }
    }
  }
}

// Run before registering the storage snapshot handler or restoring any window.
export async function prepareManaged(root: string) {
  setNativeTranslations(desktopStartupBundle(app.getPreferredSystemLanguages()))
  const desktop = app.isPackaged ? path.dirname(root) : app.getPath("userData")

  if (!import.meta.env.OPENCODE_DESKTOP_EXTENSION) throw new Error("Missing desktop extension")

  if (app.isPackaged) {
    if (
      !import.meta.env.OPENCODE_SIGMA_MANAGED ||
      root !== path.join(app.getPath("appData"), APP_ID, "managed") ||
      app.getPath("userData") !== desktop
    )
      throw new Error("Invalid managed desktop profile")

    if (process.platform !== "win32") mkdirSync(root, { recursive: true, mode: 0o700 })
  } else if (desktop !== path.join(root, "desktop") || existsSync(legacyBearer(desktop)))
    throw new Error("Use a dedicated development profile")
  app.on("before-quit", quitDuringLogin)

  const stage = app.isPackaged
    ? path.join(process.resourcesPath, "sigma-lite")
    : path.join(app.getAppPath(), "resources/sigma-lite")

  const build = staged(stage)

  if (app.isPackaged && (build.version !== app.getVersion() || !build.packaged))
    throw new Error("Invalid managed desktop package")

  let dismiss: (() => void) | undefined

  try {
    const adapter = build.adapter.path
    recoverPending(root, adapter)
    const current = enrollment(root, adapter)

    if (current && app.isPackaged && existsSync(legacyBearer(desktop))) {
      // Publication may have won just before a crash, or a rollback wrote
      // another login. Compare the two identities before discarding anything.
      await bindEmployee(root, adapter, current.subject, request, "rollback")

      if (!current.current()) throw new Error("Enrollment withdrawn")
      finishUpgrade(root)
    }

    if (!current && app.isPackaged && upgradeEligible(root)) {
      await checkPreviousService(root, homedir())
      const pending = upgradeEmployee(root, adapter, build.service.path, request, () => account.status === "signing")
      account = transition(account, { type: "begin", pending })
      await pending
        .finally(() => {
          account = transition(account, { type: "settled" })
        })
        .catch((error) => {
          if (error instanceof DesktopAuthError && error.reason === "rejected") closeLegacy(root)
          throw error
        })
    } else if (!current) {
      const login = await signIn(root, adapter)

      if (!login) return false
      dismiss = login
    }
  } catch (error) {
    if (error instanceof CredentialStoreError && !app.isPackaged) {
      accountWindow("cleanup")

      return false
    }

    if (!(error instanceof WithdrawalError)) throw error
    accountWindow("withdrawal")

    return false
  }

  signInLog(root, "attach")
  const waiting = new AbortController()

  const timer = setTimeout(() => {
    if (!app.isPackaged || process.platform !== "win32") return
    void dialog
      .showMessageBox({
        message: nativeT("desktop.startup.connecting"),
        buttons: [nativeT("desktop.recovery.action.quit")],
        cancelId: 0,
        signal: waiting.signal,
      })
      .then(() => {
        if (!waiting.signal.aborted) app.exit(0)
      })
      .catch(() => {
        if (!waiting.signal.aborted) signInLog(root, "startup-dialog-failed")
      })
  }, 8000)

  try {
    connection = await attach(root, stage, request)
  } finally {
    clearTimeout(timer)
    waiting.abort()
  }

  signInLog(root, "attached")
  syncKeepRunning(root, getKeepServiceRunning())
  const active = connection

  const poll = async (previous?: NodeJS.Timeout) => {
    const until = await active.verify()
    clearTimeout(previous)
    // Keep the display deadline armed while the next grant read is in flight.
    const deadline = setTimeout(lockManaged, until - Date.now()).unref()
    setTimeout(() => void poll(deadline).catch(lockManaged), 250).unref()
  }

  await poll()

  return { dismiss }
}

// The existing account dialog runs alone in a temporary partition. No desktop
// storage, plugin, renderer RPC port or legacy bearer-file writer is attached.
function accountWindow(accountResult?: WindowBootstrap["accountResult"]) {
  const win = new BrowserWindow({
    width: 540,
    height: 470,
    webPreferences: {
      partition: randomUUID(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(app.getAppPath(), "out/preload/index.cjs"),
      additionalArguments: [windowBootstrapArgument({ id: "enrollment", accountResult })],
    },
  })

  const url = "oc://renderer/index.html?enroll"
  const contents = win.webContents
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", (event) => event.preventDefault())
  registerRendererProtocol(path.join(app.getAppPath(), "out/renderer"), contents.session.protocol)

  if (accountResult) win.once("closed", () => app.exit(0))
  void win.loadURL(url)

  return { win, contents, url }
}

function signIn(root: string, adapter: string) {
  const { win, contents, url } = accountWindow()
  const login = Promise.withResolvers<(() => void) | undefined>()

  const cancel = () => {
    login.resolve(undefined)
    app.quit()
  }

  win.once("closed", cancel)
  win.once("closed", () => ipcMain.removeHandler("desktop-tabs-account"))

  ipcMain.handle("desktop-tabs-account", async (event, action, input) => {
    if (
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      contents.getURL() !== url ||
      action !== "sign-in"
    )
      throw new Error("Invalid account request")

    await enroll(root, adapter, input, () => !win.isDestroyed() && !enrollment(root, adapter))

    // Keep the form pending through attachment. The workspace takes over before the last window closes.
    login.resolve(() => {
      win.off("closed", cancel)
      win.destroy()
    })
    await once(win, "closed")
  })

  return login.promise
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Decode untrusted IPC input here.
export async function enroll(root: string, adapter: string, input: unknown, current: () => boolean) {
  const credentials = Schema.decodeUnknownOption(
    Schema.Struct({ username: Schema.NonEmptyString, password: Schema.NonEmptyString }),
  )(input)

  if (account.status !== "open" || Option.isNone(credentials)) throw new Error("MANAGED_SIGN_IN_FAILED")

  // Never return network errors, Keychain diagnostics or schema input to the dialog.
  signInLog(root, "begin")

  const pending = replaceEnrollment(
    root,
    adapter,
    () => signInEmployee(root, adapter, credentials.value),
    () => account.status === "signing" && current(),
    () => {
      signInLog(root, "publish")

      if (!connection) return
      // The old item can block on Keychain approval. Close authenticated
      // windows first and report only the settled replacement outcome.
      retire()
      void pending.then(
        () => accountWindow("signed-in"),
        (error) => accountWindow(recovery(error)),
      )
      connection.withdraw()
    },
  )

  account = transition(account, { type: "begin", pending })
  await pending
    .finally(() => {
      account = transition(account, { type: "settled" })
    })
    .then(() => {
      if (app.isPackaged) finishUpgrade(root)
      else signInLog(root, "enrolled")
    })
    .catch((error) => {
      signInLog(root, "failed")
      const key = authenticationMessage(error instanceof Error ? error : undefined)
      throw new Error("MANAGED_SIGN_IN_FAILED " + key)
    })
}

async function signInEmployee(root: string, adapter: string, user: { username: string; password: string }) {
  signInLog(root, "sso")

  const response = await request("https://sso.thape.com.cn/users/sign_in", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: { Accept: "application/json", "Content-Type": "application/json", "JWT-AUD": "opencode" },
    body: JSON.stringify({ user: { ...user, username: user.username.trim() } }),
  }).catch(() => {
    throw new DesktopAuthError("unavailable")
  })

  signInLog(root, "sso", response.status)

  if (response.status === 401 || response.status === 422 || response.status === 403)
    throw new DesktopAuthError("invalid")

  if (!response.ok) throw new DesktopAuthError("unavailable")

  const data = Schema.decodeUnknownOption(Schema.Struct({ jwt_token: Schema.NonEmptyString }))(
    await response.json().catch(() => undefined),
  )

  if (Option.isNone(data)) throw new DesktopAuthError("invalid")
  const token = data.value.jwt_token.trim()
  signInLog(root, "employee")

  const employee = await desktopEmployee(token, async (url, init) => {
    const result = await request(url, init)
    signInLog(root, "employee", result.status)

    return result
  })

  signInLog(root, "profile")

  if (app.isPackaged) {
    const build = staged(path.join(process.resourcesPath, "sigma-lite"))

    if ((await verifyEntitlement(build.service.path, token)) !== employee.subject)
      throw new DesktopAuthError("mismatch")
  }

  await bindEmployee(root, adapter, employee.subject, request, app.isPackaged ? "interactive" : "development")

  return token
}

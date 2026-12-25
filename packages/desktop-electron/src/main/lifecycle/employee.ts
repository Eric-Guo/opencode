import { app, BrowserWindow, dialog, ipcMain, session } from "electron"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import path from "node:path"
import { enrollment, logoutEnrollment, profile, replaceEnrollment, WithdrawalError } from "@opencode/thape/managed"
import { desktopEmployee } from "@opencode/thape/sso"
import { Option, Predicate, Schema } from "effect"
import { APP_ID } from "../constants"
import { signInLog } from "./sign-in-log"
import { bindEmployee, legacyBearer } from "./upgrade"
import { transition, type State } from "./account-machine"
import { windowBootstrapArgument, type WindowBootstrap } from "../../shared/window-bootstrap"
import { attach, LegacyServiceActiveError, staged } from "../service/managed"
import { getKeepServiceRunning, syncKeepRunning } from "../service/keep-running"
import { nativeT } from "../native/translations"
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
    logoutEnrollment(root, active.adapter, active.enrollmentID)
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

  if (app.isPackaged && process.platform === "win32") {
    const choice = await dialog.showMessageBox({
      type: "warning",
      message: nativeT(error instanceof LegacyServiceActiveError ? "desktop.startup.legacy" : "desktop.startup.failed"),
      buttons: [nativeT("desktop.recovery.action.relaunch"), nativeT("desktop.recovery.action.quit")],
      defaultId: 0,
      cancelId: 1,
    })

    // Relaunch only on an explicit choice, without replaying launch links.
    if (choice.response === 0) app.relaunch({ args: [] })
  }
}

// Run before registering the storage snapshot handler or restoring any window.
export async function prepareManaged(root: string) {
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
    const current = enrollment(root, build.adapter.path)
    // A rollback may have signed in to a different account. Require a new
    // comparison before restoring even the first window.

    if (current && existsSync(legacyBearer(desktop))) current.retire(build.adapter.path)

    if (!current || !current.current()) {
      if (readdirSync(root).some((name) => name.startsWith("cleanup-"))) {
        accountWindow("cleanup")

        return false
      }

      const login = await signIn(root, build.adapter.path)

      if (!login) return false
      dismiss = login
    }
  } catch (error) {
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

      if (app.isPackaged) rmSync(legacyBearer(path.dirname(root)), { force: true })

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
    .then(() => signInLog(root, "enrolled"))
    .catch(() => {
      signInLog(root, "failed")
      throw new Error("MANAGED_SIGN_IN_FAILED")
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
  })

  signInLog(root, "sso", response.status)

  if (!response.ok) throw new Error("SSO sign-in failed")
  const data = Schema.decodeUnknownOption(Schema.Struct({ jwt_token: Schema.NonEmptyString }))(await response.json())

  if (Option.isNone(data)) throw new Error("SSO sign-in failed")
  const token = data.value.jwt_token.trim()
  signInLog(root, "employee")

  const employee = await desktopEmployee(token, async (url, init) => {
    const result = await request(url, init)
    signInLog(root, "employee", result.status)

    return result
  })

  signInLog(root, "profile")
  await bindEmployee(profile(root, adapter), employee.subject, request, app.isPackaged ? path.dirname(root) : undefined)
  signInLog(root, "configuration")
  const config = path.join(root, "config/opencode/service-eric_dev.json")

  if (!existsSync(config)) {
    mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 })
    const socket = createServer()
    await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve))
    const address = socket.address()
    socket.close()

    if (!address || Predicate.isString(address)) throw new Error("Missing managed port")
    writeFileSync(config, JSON.stringify({ port: address.port }), { flag: "wx", mode: 0o600 })
  }

  signInLog(root, "credential-store")

  return token
}

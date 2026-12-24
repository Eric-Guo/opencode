import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { enableCompileCache } from "node:module"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { app } from "electron"
import { desktopOwner } from "@opencode/thape/managed"
import { debugBuild, memoryLogInterval } from "@opencode/gui-plugins/debug/options"
import { APP_ID, APP_NAME, APP_USER_MODEL_ID, CHANNEL } from "../constants"
import { debuggingSwitches } from "../diagnostics/options"
import { applySmoothScrolling } from "../native/smooth-scrolling"

const testOnboarding = process.env.OPENCODE_TEST_ONBOARDING === "1"

const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"

// Runs synchronously from the entry module, before Chromium is ready: command-line switches only
// take effect before ready, the single-instance lock is scoped to userData, and the early window
// needs userData to find the persisted window list and state.
export function configureApplication() {
  if (app.isPackaged && import.meta.env.OPENCODE_SIGMA_MANAGED) {
    if (testOnboarding || CHANNEL !== "dev" || !import.meta.env.OPENCODE_DESKTOP_EXTENSION)
      throw new Error("Invalid SigmaAgents desktop build")

    for (const key of Object.keys(process.env)) {
      if (key.endsWith("_RENDERER_URL") || key.startsWith("NEXUS_") || key.startsWith("THAPE_")) delete process.env[key]
    }

    delete process.env.OPENCODE_DESKTOP_TEST_ROOT
    delete process.env.OPENCODE_DESKTOP_USER_DATA
    delete process.env.OPENCODE_CONFIG_DIR
    delete process.env.OPENCODE_DB
    process.env.SIGMA_LITE_ROOT = path.join(app.getPath("appData"), APP_ID, "managed")
  }

  try {
    process.chdir(homedir())
  } catch {}

  process.env.OPENCODE_DISABLE_EMBEDDED_WEB_UI = "true"

  app.setName(APP_NAME)
  app.setAppUserModelId(APP_USER_MODEL_ID)
  const features = app.commandLine.getSwitchValue("enable-features")
  app.commandLine.appendSwitch("enable-features", features ? `${jsCallStackFeature},${features}` : jsCallStackFeature)

  const build = { packaged: app.isPackaged, channel: CHANNEL }

  const debug =
    process.env.SIGMA_LITE_ROOT !== undefined
      ? { pipe: false, port: undefined }
      : debuggingSwitches(
          build,
          process.env.OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT,
          app.commandLine.hasSwitch("remote-debugging-port")
            ? app.commandLine.getSwitchValue("remote-debugging-port")
            : undefined,
          app.commandLine.hasSwitch("remote-debugging-pipe"),
        )

  for (const name of ["remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address"])
    app.commandLine.removeSwitch(name)

  if (debug.pipe) app.commandLine.appendSwitch("remote-debugging-pipe")

  if (debug.port !== undefined) {
    app.commandLine.appendSwitch("remote-debugging-port", debug.port)
    app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1")
  }

  // Precise heap sizes need a launch switch. The debug bar's toggle starts the log without one.
  if (debugBuild(build) && memoryLogInterval(process.env.OPENCODE_DESKTOP_MEMORY_LOG) !== undefined)
    app.commandLine.appendSwitch("enable-precise-memory-info")

  const testRoot = createTestRoot()
  const customUserData = debugBuild(build) && !testRoot ? process.env.OPENCODE_DESKTOP_USER_DATA : undefined
  app.setPath(
    "userData",
    customUserData ?? (testRoot ? path.join(testRoot, "desktop") : path.join(app.getPath("appData"), APP_ID)),
  )

  if (customUserData) {
    app.setPath("sessionData", path.join(customUserData, "session"))
  }

  // Reads the settings store, so it runs once userData is set.
  applySmoothScrolling()

  if (testRoot) {
    app.setPath("sessionData", path.join(testRoot, "session"))

    if (testOnboarding || process.env.SIGMA_LITE_ROOT !== undefined) {
      if (process.platform === "darwin") app.setPath("home", testRoot)
      app.setPath("documents", path.join(testRoot, "documents"))
    }
  }

  // V8 bytecode for the main bundle survives between launches, like the renderer's code cache.
  enableCompileCache(path.join(app.getPath("userData"), "compile-cache"))
}

export function acquireApplicationLock() {
  if (!app.requestSingleInstanceLock()) {
    app.quit()

    return false
  }

  // Keep the normal single-instance lock across enrollment and relaunch.
  // Select renderer storage before Chromium creates any persistent partition.
  const root = process.env.SIGMA_LITE_ROOT

  if (app.isPackaged && import.meta.env.OPENCODE_SIGMA_MANAGED && root) {
    const desktop = managedDesktop(root)

    if (desktop !== app.getPath("userData")) {
      mkdirSync(desktop, { recursive: true, mode: 0o700 })

      if (realpathSync.native(desktop) !== desktop) throw new Error("Invalid managed desktop directory")
      app.setPath("userData", desktop)
      app.setPath("sessionData", desktop)
    } else if (!existsSync(path.join(root, "owner"))) {
      // Chromium creates Local Storage even for an empty sign-in dialog. Keep
      // it away from both first-install detection and unverified browser state.
      const login = path.join(desktop, "enrollment-session")
      mkdirSync(login, { recursive: true, mode: 0o700 })
      app.setPath("sessionData", login)
    }
  }

  return true
}

export function managedDesktop(root: string) {
  const file = path.join(root, "owner")
  const owner = existsSync(file) ? desktopOwner(file) : undefined

  return owner?.isolated ? path.join(root, "desktop-" + owner.scope) : path.dirname(root)
}

function createTestRoot() {
  if (app.isPackaged && import.meta.env.OPENCODE_SIGMA_MANAGED) return

  const root = testOnboarding
    ? path.join(tmpdir(), `opencode-onboarding-${randomUUID()}`)
    : process.env.OPENCODE_DESKTOP_TEST_ROOT

  if (process.env.SIGMA_LITE_ROOT !== undefined) {
    if (!root || root !== process.env.SIGMA_LITE_ROOT || root !== homedir())
      throw new Error("Managed desktop requires an isolated home")
    delete process.env.THAPE_SSO_BEARER_API_KEY
  }

  if (!root) return undefined

  if (testOnboarding) rmSync(root, { recursive: true, force: true })

  for (const dir of ["data", "config", "cache", "state", "desktop", "session", "documents"])
    mkdirSync(path.join(root, dir), { recursive: true })

  if (testOnboarding) process.env.OPENCODE_DB = ":memory:"

  process.env.XDG_DATA_HOME = path.join(root, "data")
  process.env.XDG_CONFIG_HOME = path.join(root, "config")
  process.env.XDG_CACHE_HOME = path.join(root, "cache")
  process.env.XDG_STATE_HOME = path.join(root, "state")

  return root
}

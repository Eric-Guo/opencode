import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { enableCompileCache } from "node:module"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { app } from "electron"
import { debugBuild, memoryLogInterval } from "@opencode/gui-plugins/debug/options"
import { APP_ID, APP_NAME, APP_USER_MODEL_ID, CHANNEL, PRIVATE_QA } from "../constants"
import { debuggingSwitches } from "../diagnostics/options"
import { applySmoothScrolling } from "../native/smooth-scrolling"

const testOnboarding = process.env.OPENCODE_TEST_ONBOARDING === "1"

const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"

// Runs synchronously from the entry module, before Chromium is ready: command-line switches only
// take effect before ready, the single-instance lock is scoped to userData, and the early window
// needs userData to find the persisted window list and state.
export function configureApplication() {
  if (PRIVATE_QA) {
    if (testOnboarding || CHANNEL !== "dev" || !import.meta.env.OPENCODE_DESKTOP_EXTENSION)
      throw new Error("Invalid private desktop build")
    const root = path.join(homedir(), ".sigmaagents-qa")

    if (process.platform === "win32") {
      execFileSync(path.join(process.resourcesPath, "sigma-lite/sigma-windows.exe"), ["profile", root], {
        windowsHide: true,
      })
      process.env.USERPROFILE = root
      process.env.APPDATA = path.join(root, "config")
      process.env.LOCALAPPDATA = path.join(root, "data")
    }

    mkdirSync(root, { recursive: true, mode: 0o700 })
    const stat = lstatSync(root)

    if (
      !stat.isDirectory() ||
      realpathSync(root) !== root ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077))
    )
      throw new Error("Private desktop requires a dedicated profile")
    process.env.HOME = root
    process.env.SIGMA_LITE_ROOT = root
    process.env.OPENCODE_DESKTOP_TEST_ROOT = root

    for (const key of Object.keys(process.env)) {
      if (key.endsWith("_RENDERER_URL") || key.startsWith("NEXUS_") || key.startsWith("THAPE_")) delete process.env[key]
    }

    delete process.env.OPENCODE_CONFIG_DIR
    delete process.env.OPENCODE_DB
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
      if (process.platform === "darwin" || PRIVATE_QA) app.setPath("home", testRoot)
      app.setPath("documents", path.join(testRoot, "documents"))
    }
  }

  // V8 bytecode for the main bundle survives between launches, like the renderer's code cache.
  enableCompileCache(path.join(app.getPath("userData"), "compile-cache"))
}

export function acquireApplicationLock() {
  if (app.requestSingleInstanceLock()) return true
  app.quit()

  return false
}

function createTestRoot() {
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

// Short-lived native launcher. Run from a private installation with a trusted
// build receipt next to this file. Never give Rune a service credential.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, existsSync } from "node:fs"
import path from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"

process.umask(0o077)
const host = "127.0.0.1"
let child
let startup
let stopReading
let service
let retiring = false
let phase = "attach"
let log
async function lock(reason = "unavailable", withdraw, error) {
  // Once permission can have reached the owner, only the owner and Rune know the outcome.
  if (retiring) return
  retiring = true
  clearTimeout(startup)
  stopReading?.()
  service?.close()
  if (phase === "permitted" || phase === "acknowledged") {
    child?.stdin.destroy()
    child?.stdout.destroy()
    child?.unref()
    log?.("indeterminate", error)
    console.error("Lite startup indeterminate. Check the existing window before reopening.")
    process.exit(79)
  }
  let stopped
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    // EOF retires a responsive reader. Also reap a stuck image before exiting.
    const rune = child
    stopped = new Promise((resolve) => {
      const stop = setTimeout(() => rune.kill("SIGKILL"), 500)
      rune.once("exit", () => {
        clearTimeout(stop)
        resolve()
      })
      rune.stdin.end()
    })
  }
  log?.(reason, error)
  console.error(
    new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }),
    "Lite locked (" + reason + "). Verify sign-in in Electron and reopen Lite.",
  )
  if (withdraw)
    await withdraw().catch((error) => {
      console.error(
        error instanceof WithdrawalError
          ? "Enrollment withdrawal failed. Restore profile write access and retry --logout."
          : "Credential cleanup incomplete. Retry --logout.",
      )
    })
  if (stopped) await stopped
  process.exit(78)
}
process.on("uncaughtException", (error) => lock("unavailable", undefined, error))
process.on("unhandledRejection", (error) => lock("unavailable", undefined, error))
process.on("SIGTERM", () => lock("closed"))
process.on("SIGINT", () => lock("closed"))

const windows = process.platform === "win32"
function digest(file, buffer) {
  const hash = createHash("sha256")
  const fd = openSync(file, "r")
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null)
      if (count === 0) return hash.digest("hex")
      hash.update(buffer.subarray(0, count))
    }
  } finally {
    closeSync(fd)
  }
}

function privatePath(file, directory) {
  const stat = lstatSync(file)
  if (
    (!windows && (stat.uid !== process.getuid() || stat.mode & 0o077)) ||
    !(directory ? stat.isDirectory() : stat.isFile())
  )
    lock("ownership")
  return file
}

const input = process.argv[2]
const directory = path.dirname(fileURLToPath(import.meta.url))

const build = JSON.parse(readFileSync(new URL("./lite-build.json", import.meta.url)))
const files = [build.rune, build.launcher]
const standalone = build.runtime && process.argv.length === 3 && input.startsWith("--")
const action = standalone ? input : process.argv[3]
const reset = action === "--reset-account"
const signingOut = action === "--logout"
const maintenance = reset || signingOut
const base = build.runtime
  ? path.join(windows ? process.env.APPDATA : path.join(homedir(), "Library/Application Support"), "ai.opencode.desktop")
  : undefined
if (build.runtime) {
  const suffix = windows ? ".exe" : ""
  if (standalone && !maintenance && action !== "--shortcut" && action !== "--attach") lock("profile")
  // The Windows shortcut can start in the install directory. The detached
  // service and lease helper must not keep that directory open during updates.
  if (windows) process.chdir(homedir())
  if (
    build.runtime.path !== "node" + suffix ||
    build.rune.path !== (windows ? "opencode-desktop.exe" : "SigmaAgents Lite") ||
    build.launcher.path !== "managed.mjs" ||
    build.entry.path !== "sigma-lite.mjs" ||
    process.execPath !== path.join(directory, build.runtime.path)
  )
    lock("runtime")
  files.push(build.entry, build.runtime)
  if (windows) {
    if (build.library.path !== "opencode-desktop.dll") lock("library")
    files.push(build.library)
  }
}
const buffer = Buffer.allocUnsafe(256 * 1024)
for (const file of files) {
  file.path = path.resolve(directory, file.path)
  if (realpathSync(file.path) !== file.path) lock("build")
  if (digest(file.path, buffer) !== file.sha256) lock("build")
}
const plugin = fileURLToPath(new URL("./sigma-plm", import.meta.url))
for (const file of ["init.js", "plugin.toml", "locales/en.json", "locales/zh.json"]) {
  if (digest(path.join(plugin, file), buffer) !== build.plugin?.[file]) lock("plugin")
}
const { accountDesktop, AccountRequired, attach, logout, resetAccount, WithdrawalError, windowsEnvironment, liteLog, liteRecovery } =
  await import("./managed.mjs")
const root = build.runtime ? path.join(accountDesktop(base), "managed") : input
if (!standalone && input !== root) lock("profile")
if (standalone && !windows) process.env.TMPDIR = path.join(root, "cache")
// The account host creates a first-use profile. Only maintenance can create
// one here, including when signing out before the first publication.
if (!build.runtime || lstatSync(root, { throwIfNoEntry: false })) {
  if (privatePath(root, true) !== realpathSync(root)) lock("profile")
}
if (reset) {
  if (!build.runtime) await lock("packaged desktop required")
  try {
    await resetAccount(base, directory)
  } catch {
    console.error("Account reset incomplete. Close both desktops, wait for the service to stop, then retry --reset-account.")
    process.exit(78)
  }
  console.log("Account reset complete. Set or clear the environment key before opening either desktop.")
  process.exit(0)
}
if (signingOut) {
  try {
    if (build.runtime) mkdirSync(windows ? path.dirname(root) : root, { recursive: true, mode: 0o700 })
    logout(root, directory)
  } catch (error) {
    await lock(error instanceof WithdrawalError ? "withdrawal incomplete, restore profile write access" : "sign-out incomplete")
  }
  process.exit(0)
}
log = (event, error) => liteLog(root, event, phase, error)
log("launch")
service = await attach(root, directory).catch((error) => {
  if (standalone && action === "--shortcut" && error instanceof AccountRequired) process.exit(76)
  console.error(liteRecovery(error))
  return lock(
    error instanceof WithdrawalError ? "withdrawal incomplete, restore profile write access and retry --logout" : "unavailable",
    undefined,
    error,
  )
})
phase = "startup"
// Lite's 24 s budget includes the grant POST. The owner's separate 25 s
// reservation starts at issuance and ends early on confirmed presence.
const deadline = service.grantRequested + 24_000
const remaining = () => Math.ceil(deadline - performance.now())
if (!(remaining() > 0)) await lock("startup")
startup = setTimeout(() => lock("startup"), remaining())
const project = build.runtime ? path.join(service.home, "agent7777") : realpathSync(process.argv[3])
if (build.runtime) {
  mkdirSync(project, { recursive: true, mode: 0o700 })
  if (!lstatSync(project).isDirectory() || realpathSync(project) !== project) lock("project")
}
const home = service.liteHome
mkdirSync(home, { recursive: true, mode: 0o700 })
privatePath(home, true)
if (windows) mkdirSync(path.join(home, "cache"), { recursive: true })
const portFile = path.join(home, "port")
// The previous relay port is part of every persisted ServerKey. Preserve
// it as a logical name only. New profiles have a stable, non-routable key.
const logical = existsSync(portFile) ? readFileSync(privatePath(portFile, false), "utf8") : "0"
if (!/^(0|[1-9][0-9]{0,4})$/.test(logical) || Number(logical) > 65535) await lock("profile")
launch()

function launch() {
  const args = [
    "--server",
    "http://" + host + ":" + logical,
    "--no-local-server",
    "--pairing-service",
    "managed",
    "--directory",
    project,
    "--plugin-dir",
    plugin,
  ]
  if (!build.runtime && process.argv[4] === "--inspect") args.push("--inspect-socket", path.join(home, "ui.sock"))
  const allowance = remaining()
  if (retiring || allowance <= 0) return lock("startup")
  const command = windows ? service.adapter : build.rune.path
  const parameters = windows ? ["launch-lite", String(process.pid), build.rune.path, ...args] : args
  const rune = spawn(command, parameters, {
    detached: true,
    windowsHide: true,
    cwd: project,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      HOME: home,
      ...(windows
        ? windowsEnvironment(home)
        : { CFFIXED_USER_HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/sh" }),
      TMPDIR: home,
      RUNE_DIRS_ROOT: path.join(home, "profile"),
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_DATA_HOME: path.join(home, "data"),
      OPENCODE_SUPERVISED: "4",
      OPENCODE_STARTUP_MS: String(allowance),
    },
  })
  child = rune
  const disconnected = () => lock("disconnected")
  rune.stdin.once("error", disconnected)
  rune.stdout.once("error", disconnected)
  rune.once("error", disconnected)
  rune.stdout.on("data", read)
  rune.stdout.once("end", end)
  stopReading = () => {
    rune.stdout.off("data", read)
    rune.stdout.off("end", end)
    stopReading = undefined
  }

  let line = ""
  let pid
  let binding
  function read(chunk) {
    if (line.length + chunk.length > 32 || phase === "verifying" || phase === "acknowledged") return lock("unsupported")
    line += chunk.toString("latin1")
    if (!line.includes("\n")) return
    const record = line.replace(/\r?\n$/, "")
    line = ""
    if (phase === "startup" && /^ready-v4 [1-9]\d{0,9}$/.test(record)) {
      pid = Number(record.slice(9))
      if (!windows && pid !== rune.pid) return lock("unsupported")
      return propose().catch((error) => lock("unavailable", undefined, error))
    }
    if (phase === "permitted" && record === "attached-v4") {
      phase = "acknowledged"
      return
    }
    if (phase !== "preparing" || record !== "prepared-v4") return lock("unsupported")
    if (!eligible()) return lock("startup")
    phase = "permitted"
    clearTimeout(startup)
    // Do not renew the grant or kill Rune if this write or its receipt is lost.
    startup = setTimeout(disconnected, 2500)
    rune.stdin.end("open-v4 " + binding.permission + "\n")
    binding = undefined
  }

  function eligible() {
    return !retiring && child === rune && rune.exitCode === null && rune.signalCode === null &&
      rune.stdin.writable && binding.current() && remaining() > 0
  }

  async function propose() {
    if (remaining() <= 0) return lock("startup")
    phase = "verifying"
    binding = await service.bind(root, pid, windows ? rune.pid : process.pid, build.rune.path, deadline)
    const user = service.user
    const label = user.chinese_name ? `${user.chinese_name} (${user.clerk_code})` : user.clerk_code
    const record = JSON.stringify({ version: 4, label, binding: binding.binding })
    if (Buffer.byteLength(label) > 4096 || Buffer.byteLength(record) > 16384 || !eligible()) return lock("startup")
    phase = "preparing"
    rune.stdin.write(record + "\n")
  }

  function end() {
    if (phase !== "acknowledged" || line) return disconnected()
    retiring = true
    clearTimeout(startup)
    stopReading()
    rune.stdin.destroy()
    rune.stdout.destroy()
    rune.unref()
    child = undefined
    service.close()
    service = undefined
    phase = "attached"
    log("attached")
    console.log(new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }), "Lite attached", pid)
  }
}

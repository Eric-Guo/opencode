// Native supervisor. Run from a private installation with a trusted
// build receipt next to this file. Never give Rune a service credential.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync, existsSync } from "node:fs"
import path from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"

process.umask(0o077)
const host = "127.0.0.1"
let child
let startup
let stopReading
let server
let service
let retiring = false
let phase = "attach"
let log
async function lock(reason = "unavailable", withdraw, error) {
  // Rune exit and relay errors must not interrupt an in-flight withdrawal.
  if (retiring) return
  retiring = true
  clearTimeout(startup)
  stopReading?.()
  service?.close()
  server?.close()
  server?.closeAllConnections()
  let stopped
  if (child) {
    // EOF retires a responsive reader. Also reap a stuck image before exiting.
    const rune = child
    stopped = new Promise((resolve) => {
      const stop = setTimeout(() => rune.kill("SIGKILL"), 500)
      rune.once("close", () => {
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

const root = process.argv[2]
const directory = path.dirname(fileURLToPath(import.meta.url))

const build = JSON.parse(readFileSync(new URL("./lite-build.json", import.meta.url)))
const files = [build.rune, build.launcher]
const reset = process.argv[3] === "--reset-account"
const signingOut = process.argv[3] === "--logout"
const maintenance = reset || signingOut
const base = build.runtime
  ? path.join(windows ? process.env.APPDATA : path.join(homedir(), "Library/Application Support"), "ai.opencode.desktop")
  : undefined
if (build.runtime) {
  const suffix = windows ? ".exe" : ""
  const accounts = path.join(base, "accounts")
  const desktop = existsSync(accounts) ? path.join(accounts, "active") : base
  if (root !== path.join(desktop, "managed")) lock("profile")
  // The Windows shortcut can start in the install directory. The detached
  // service and lease helper must not keep that directory open during updates.
  if (windows) process.chdir(homedir())
  if (!maintenance && existsSync(path.join(root, "../.thape-sso-bearer-api-key"))) lock("enrollment")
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
// A packaged sign-out can win before the first migration creates its owner.
// The adapter creates the private Windows directory when logout validates it.
if (!build.runtime || !maintenance || existsSync(root)) {
  if (privatePath(root, true) !== realpathSync(root)) lock("profile")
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
const { attach, relay, logout, resetAccount, WithdrawalError, windowsEnvironment, liteLog, liteRecovery } = await import("./managed.mjs")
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
    if (build.runtime && !windows) mkdirSync(root, { recursive: true, mode: 0o700 })
    logout(root, directory)
  } catch (error) {
    await lock(error instanceof WithdrawalError ? "withdrawal incomplete, restore profile write access" : "sign-out incomplete")
  }
  process.exit(0)
}
log = (event, error) => liteLog(root, event, phase, error)
log("launch")
service = await attach(root, directory).catch((error) => {
  console.error(liteRecovery(error))
  return lock(
    error instanceof WithdrawalError ? "withdrawal incomplete, restore profile write access and retry --logout" : "unavailable",
    undefined,
    error,
  )
})
phase = "startup"
// Start before the grant POST so even the response transit counts against
// the owner's 25 s warm reservation. Closing the service aborts local checks.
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
const saved = existsSync(portFile)
server = relay(service, () => (phase === "permitted" || phase === "attached" ? child?.pid : undefined))
server.on("error", (error) => lock(error.code === "EADDRINUSE" ? "Lite port already in use" : "relay"))
server.listen(saved ? Number(readFileSync(portFile, "utf8")) : 0, host, () => {
  const address = server.address()
  if (!saved) writeFileSync(portFile, String(address.port), { flag: "wx" })
  const args = [
    "--server",
    "http://" + host + ":" + address.port,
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
  const rune = spawn(build.rune.path, args, {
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
      OPENCODE_SUPERVISED: "3",
      OPENCODE_STARTUP_MS: String(allowance),
    },
  })
  child = rune
  const disconnected = () => lock("disconnected")
  rune.stdin.once("error", disconnected)
  rune.stdout.once("error", disconnected)
  rune.once("error", disconnected)
  rune.once("close", (code) => {
    child = undefined
    if (retiring) return
    if (code !== 0 || phase !== "attached") return disconnected()
    service.close()
    process.exit(0)
  })

  // Each record requires an intervening reply. Any suffix in the same
  // read is premature, even if it looks like the next expected record.
  const frames = { startup: "ready-v3", preparing: "prepared-v3", permitted: "attached-v3" }
  let line = ""
  let delivery
  rune.stdout.on("data", read)
  rune.stdout.once("end", disconnected)
  stopReading = () => {
    rune.stdout.off("data", read)
    rune.stdout.off("end", disconnected)
    stopReading = undefined
  }

  function read(chunk) {
    const expected = frames[phase]
    if (!expected || line.length + chunk.length > expected.length + 2) return lock("unsupported")
    // Latin-1 preserves each byte, including invalid high bits, for exact comparison.
    line += chunk.toString("latin1")
    if (!line.endsWith("\n")) {
      if (expected.startsWith(line) || line === expected + "\r") return
      return lock("unsupported")
    }
    if (line !== expected + "\n" && line !== expected + "\r\n") return lock("unsupported")
    line = ""
    if (phase === "startup") return propose()
    if (phase === "permitted") return receipt()

    // The sole decision. No await between the live binding/presence check,
    // the final monotonic sample and issuing permission to this child.
    if (!eligible()) return lock("startup")
    phase = "permitted"
    clearTimeout(startup)
    delivery = new Promise((resolve) => {
      rune.stdin.write("open-v3\n", (error) => {
        if (error) disconnected()
        resolve()
      })
    })
  }

  function eligible() {
    return (
      !retiring &&
      child === rune &&
      rune.exitCode === null &&
      rune.signalCode === null &&
      rune.stdin.writable &&
      service.current() &&
      remaining() > 0
    )
  }

  async function propose() {
    if (remaining() <= 0) return lock("startup")
    phase = "verifying"
    try {
      await service.start(root, lock, deadline)
    } catch (error) {
      return lock("startup", undefined, error)
    }
    const user = service.user
    const label = JSON.stringify(user.chinese_name ? `${user.chinese_name} (${user.clerk_code})` : user.clerk_code)
    if (Buffer.byteLength(label) > 4096 || !eligible()) return lock("startup")
    phase = "preparing"
    rune.stdin.write(label + "\n")
  }

  async function receipt() {
    stopReading()
    rune.stdout.once("data", () => lock("unsupported"))
    await delivery
    if (retiring || child !== rune) return
    phase = "attached"
    log("attached")
    console.log(new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }), "Lite attached", rune.pid)
  }
})

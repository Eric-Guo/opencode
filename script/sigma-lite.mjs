// Development supervisor. Run from a private installation with a trusted
// build receipt next to this file. Never give Rune a service credential.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

process.umask(0o077)
const host = "127.0.0.1"
let child
let retiring = false
async function lock(reason = "unavailable", withdraw) {
  // Rune exit and failed heartbeats must not interrupt an in-flight withdrawal.
  if (retiring) return
  retiring = true
  child?.kill("SIGKILL")
  console.error(
    new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }),
    "Lite locked (" + reason + "). Verify sign-in in Electron and reopen Lite.",
  )
  if (withdraw) await withdraw()
  process.exit(78)
}
process.on("uncaughtException", () => lock())
process.on("unhandledRejection", () => lock())
process.on("SIGTERM", () => lock("closed"))
process.on("SIGINT", () => lock("closed"))

function privatePath(file, directory) {
  const stat = lstatSync(file)
  if (stat.uid !== process.getuid() || stat.mode & 0o077 || !(directory ? stat.isDirectory() : stat.isFile()))
    lock("ownership")
  return file
}

const root = privatePath(realpathSync(process.argv[2]), true)

const build = JSON.parse(readFileSync(new URL("./lite-build.json", import.meta.url)))
for (const file of [build.rune, build.launcher]) {
  if (createHash("sha256").update(readFileSync(file.path)).digest("hex") !== file.sha256) lock("build")
}
const plugin = fileURLToPath(new URL("./sigma-plm", import.meta.url))
for (const file of ["init.js", "plugin.toml", "locales/en.json", "locales/zh.json"]) {
  if (
    createHash("sha256")
      .update(readFileSync(path.join(plugin, file)))
      .digest("hex") !== build.plugin?.[file]
  )
    lock("plugin")
}
const { attach, relay, logout } = await import("./managed.mjs")
if (process.argv[3] === "--logout") {
  logout(root, path.dirname(plugin))
  process.exit(0)
}
const project = realpathSync(process.argv[3])
const service = await attach(root, path.dirname(plugin))
async function verify(starting = false, extend = true) {
  const until = await service.verify(starting, extend)
  if (extend) child?.stdin.write(until + "\n")
}

const home = path.join(root, "lite-" + service.scope)
mkdirSync(home, { recursive: true, mode: 0o700 })
privatePath(home, true)
const portFile = path.join(home, "port")
const saved = existsSync(portFile)
const server = relay(service, () => child?.pid, lock)
server.on("error", (error) => lock(error.code === "EADDRINUSE" ? "Lite port already in use" : "relay"))
server.listen(saved ? Number(readFileSync(portFile, "utf8")) : 0, host, async () => {
  const address = server.address()
  if (!saved) writeFileSync(portFile, String(address.port), { flag: "wx" })
  const args = [
    "--server",
    "http://" + host + ":" + address.port,
    "--no-local-server",
    "--directory",
    project,
    "--plugin-dir",
    plugin,
  ]
  if (process.argv[4] === "--inspect") args.push("--inspect-socket", path.join(home, "ui.sock"))
  await verify(true)
  child = spawn(build.rune.path, args, {
    cwd: project,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      HOME: home,
      CFFIXED_USER_HOME: home,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      SHELL: "/bin/sh",
      TMPDIR: home,
      RUNE_DIRS_ROOT: path.join(home, "profile"),
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_DATA_HOME: path.join(home, "data"),
      OPENCODE_SUPERVISED: "1",
    },
  })
  // Rune can close stdin just before its normal exit reaches Node. Let
  // the exit status decide, bounded by the last display deadline.
  child.stdin.once("error", (error) => {
    if (error.code !== "EPIPE") lock("disconnected")
    setTimeout(() => lock("disconnected"), 1500)
  })
  child.once("exit", (code) => {
    child = undefined
    if (retiring) return
    if (code !== 0) lock("disconnected")
    process.exit(0)
  })
  // Keep an existing owner present during image validation, without issuing
  // display deadlines or claiming a service that has never had a ready client.
  const presence = setInterval(() => void service.verify(true, false).catch(() => lock()), 2000)
  const startup = setTimeout(() => lock("startup"), 15000)
  await new Promise((resolve) => {
    child.stdout.once("data", (message) => {
      if (message.toString().trim() !== "ready") lock("unsupported")
      clearInterval(presence)
      clearTimeout(startup)
      resolve()
    })
  })
  // The OS may have spent several seconds verifying the signed image.
  // Recheck the original binding before permitting any profile access.
  await verify(true)
  await verify()
  console.log(new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }), "Lite attached", child.pid)
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    await verify()
  }
})

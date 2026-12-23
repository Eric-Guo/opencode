// Development supervisor. Run from a private installation with a trusted
// build receipt next to this file. Never give Rune a service credential.
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs"
import { Agent, createServer, request } from "node:http"
import { connect } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"

process.umask(0o077)
const host = "127.0.0.1"
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
let child
function lock(reason = "unavailable") {
  child?.kill("SIGKILL")
  console.error(
    new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }),
    "Lite locked (" + reason + "). Verify sign-in in Electron and reopen Lite.",
  )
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
const project = realpathSync(process.argv[3])
const build = JSON.parse(readFileSync(new URL("./lite-build.json", import.meta.url)))
for (const file of [build.service, build.rune]) {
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
const registration = path.join(root, "state/opencode/service-eric_dev.json")
const snapshot = () => readFileSync(privatePath(registration, false), "utf8")
const original = snapshot()
const service = JSON.parse(original)
const port = Number(new URL(service.url).port)
if (
  !port ||
  service.url !== "http://" + host + ":" + port ||
  !uuid.test(service.id) ||
  !Number.isSafeInteger(service.pid) ||
  service.pid <= 1 ||
  !service.password ||
  service.version !== build.version
)
  lock("registration")

function command(file, ...args) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"] }).trim()
}
function sockets(pid, state) {
  return command("/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:" + state, "-Fn").split("\n")
}
function owner() {
  const identity = command("/bin/ps", "-p", String(service.pid), "-o", "uid=,lstart=,comm=")
  if (
    Number(identity.split(/\s/)[0]) !== process.getuid() ||
    !identity.endsWith(" " + build.service.path) ||
    !sockets(service.pid, "LISTEN").includes("n" + host + ":" + port)
  )
    lock("listener")
  return identity
}
const identity = owner()
function peer(pid, socket) {
  return sockets(pid, "ESTABLISHED").includes(
    "n" + host + ":" + socket.remotePort + "->" + host + ":" + socket.localPort,
  )
}

// Pin each actual connection before writing even the authorization header.
const agent = new Agent({ keepAlive: true })
agent.createConnection = (_, done) => {
  const socket = connect(port, host, () => {
    if (!peer(service.pid, socket) || snapshot() !== original) lock("replacement")
    socket.off("error", done)
    done(null, socket)
  })
  socket.once("error", done)
}
const authorization = "Basic " + Buffer.from("opencode:" + service.password).toString("base64")
function upstream(method, url, headers, receive, cancelled = () => false) {
  const req = request(
    { host, port, method, path: url, agent, headers: { ...headers, host: host + ":" + port, authorization } },
    receive,
  )
  req.on("error", () => {
    if (!cancelled()) lock("disconnected")
  })
  return req
}
function read(url) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => lock("timeout"), 900)
    upstream("GET", url, {}, (res) => {
      if (res.statusCode === 404) lock("unsupported")
      if (res.statusCode !== 200) lock("denied")
      if (url === "/_desktop/grant" && res.headers["cache-control"] !== "no-store") lock("unsupported")
      let body = ""
      res.on("data", (chunk) => {
        body += chunk
      })
      res.on("end", () => {
        clearTimeout(timer)
        resolve(JSON.parse(body))
      })
    }).end()
  })
}
let lease
async function verify(starting = false, extend = true) {
  const start = Date.now()
  if (!starting && lease && start >= lease.until) lock("expired")
  const grant = await read("/_desktop/grant")
  if (grant.status !== "verified")
    lock(["expired", "denied", "mismatch", "missing"].includes(grant.status) ? grant.status : "unavailable")
  if (
    !uuid.test(grant.scope) ||
    !uuid.test(grant.generation) ||
    grant.instance !== service.id ||
    !Number.isSafeInteger(grant.expires) ||
    grant.expires > start + 46000 ||
    (lease && (lease.scope !== grant.scope || lease.generation !== grant.generation)) ||
    snapshot() !== original ||
    owner() !== identity
  )
    lock("changed")
  const until = Math.min(start + 1500, grant.expires)
  if (Date.now() >= until || (!starting && lease && Date.now() >= lease.until)) lock("expired")
  if (!extend) return
  lease = { scope: grant.scope, generation: grant.generation, until }
  child?.stdin.write(until + "\n")
}
await verify()
const info = await read("/api/info")
if (info.pid !== service.pid || info.version !== build.version) lock("version")

const home = path.join(root, "lite-" + lease.scope)
mkdirSync(home, { recursive: true, mode: 0o700 })
privatePath(home, true)
const portFile = path.join(home, "port")
const seen = new WeakSet()
function current() {
  if (Date.now() >= lease.until || snapshot() !== original) lock("expired")
}
const relay = createServer((req, res) => {
  current()
  if (!child || (!seen.has(req.socket) && !peer(child.pid, req.socket))) return res.destroy()
  seen.add(req.socket)
  if (!req.url.startsWith("/api/")) return res.writeHead(404).end()
  const call = upstream(
    req.method,
    req.url,
    { ...req.headers, "x-sigma-lite": "1" },
    async (response) => {
      current()
      if (response.statusCode === 401) lock("denied")
      // The API also uses 403 for permission failures. Verify the original
      // binding independently without racing the polling loop's deadline.
      if (response.statusCode === 403) await verify(false, false)
      if (res.destroyed) return response.destroy()
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    },
    () => res.destroyed,
  )
  res.on("close", () => {
    if (!res.writableFinished) call.destroy()
  })
  req.pipe(call)
})
relay.listen(existsSync(portFile) ? Number(readFileSync(portFile, "utf8")) : 0, host, async () => {
  const address = relay.address()
  if (!existsSync(portFile)) writeFileSync(portFile, String(address.port), { flag: "wx" })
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
  await verify()
  child = spawn(build.rune.path, args, {
    cwd: project,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      HOME: home,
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
  child.once("exit", (code) => {
    child = undefined
    if (code !== 0) lock("disconnected")
    process.exit(0)
  })
  const startup = setTimeout(() => lock("startup"), 15000)
  await new Promise((resolve) => {
    child.stdout.once("data", (message) => {
      if (message.toString().trim() !== "ready") lock("unsupported")
      clearTimeout(startup)
      resolve()
    })
  })
  // The OS may have spent several seconds verifying the signed image.
  // Recheck the original binding before permitting any profile access.
  await verify(true)
  console.log(new Date().toLocaleString("en-AU", { timeZone: "Australia/Perth" }), "Lite attached", child.pid)
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    await verify()
  }
})

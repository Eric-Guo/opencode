import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pluginFiles } from "./plugin.mjs"

// Drive the staged entry. The pipe controls the clock at each handoff so a
// preparation can arrive later than the label, independently of OS scheduling.
const managed = `
import { createServer } from "node:http"
import { ChildProcess } from "node:child_process"
let now = 11000
let current = true
Object.defineProperty(performance, "now", { value: () => now })
const mode = process.env.MODE
const spawn = ChildProcess.prototype.spawn
ChildProcess.prototype.spawn = function (...args) {
  const result = spawn.apply(this, args)
  if (mode === "broken") {
    const write = this.stdin.write.bind(this.stdin)
    this.stdin.write = (data, callback) => {
      if (!data.startsWith("open-v3")) return write(data, callback)
      queueMicrotask(() => callback(new Error("EPIPE")))
      return false
    }
  }
  const emit = this.stdout.emit
  this.stdout.emit = function (event, ...args) {
    if (event !== "data") return emit.call(this, event, ...args)
    const line = args[0].toString()
    if (line.startsWith("ready")) now = 16000
    if (line.startsWith("prepared") || line.startsWith("attached-v2")) {
      if (mode === "withdraw") current = false
      if (mode === "exact") now = 24000
      if (mode === "late") now = 24001
    }
    if (line.startsWith("attached-v3")) now = 25000
    if (mode !== "fragmented") return emit.call(this, event, ...args)
    for (const byte of args[0]) emit.call(this, event, Buffer.of(byte))
    return true
  }
  return result
}
export const liteLog = () => {}
export const relay = () => createServer()
export const attach = async root => ({
  liteHome: root, user: { clerk_code: "fixture", chinese_name: "合成用户" }, grantRequested: 0,
  current: () => current, close() {}, async start() { now = mode === "verification" ? 24000 : 23999 }
})`

// The private executable observes what the supervisor actually wrote. A v2
// image crosses its gate on the label alone.
const imageSource = `#!${Bun.which("node")}
const fs = require("node:fs")
const mode = fs.readFileSync("mode", "utf8")
const old = process.env.OPENCODE_SUPERVISED === "2"
const opened = () => fs.writeFileSync("opened", "")
const ready = old || mode === "legacy" ? "ready-v2" : "ready-v3"
if (process.env.OPENCODE_STARTUP_MS !== "13000") process.exit(1)
if (mode === "overflow") process.stdout.write("x".repeat(8192))
else if (mode === "partial") process.stdout.end("ready-v3")
else if (mode === "order") console.log("prepared-v3")
else if (mode === "duplicate") process.stdout.write(ready + "\\n" + ready + "\\n")
else process.stdout.write(ready + "\\r\\n")
const lines = require("node:readline").createInterface({ input: process.stdin })
lines.once("line", label => {
  fs.writeFileSync("proposed", "")
  if (JSON.parse(label) !== "合成用户 (fixture)") process.exit(1)
  if (old) {
    opened()
    return console.log("attached-v2")
  }
  if (mode === "death") process.exit(0)
  if (mode === "extra") return process.stdout.write("prepared-v3\\nprepared-v3\\n")
  if (mode === "malformed") return console.log(" prepared-v3")
  console.log("prepared-v3")
  lines.once("line", permission => {
    if (permission !== "open-v3") process.exit(1)
    opened()
    console.log("attached-v3")
    process.exit(0)
  })
})`

test.skipIf(process.platform === "win32")(
  "Lite requires one timely permission and accepts a delayed receipt on a fragmented pipe",
  () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "lite-")))
    try {
      const entry = path.join(root, "sigma-lite.mjs")
      copyFileSync(path.resolve(import.meta.dir, "../sigma-lite.mjs"), entry)
      mkdirSync(path.join(root, "sigma-plm/locales"), { recursive: true })
      function image(name, data) {
        writeFileSync(path.join(root, name), data, { mode: 0o700 })
        return { path: name, sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex") }
      }
      const plugin = Object.fromEntries(pluginFiles.map((name) => [name, image("sigma-plm/" + name, name).sha256]))
      const rune = image("rune", imageSource)
      const launcher = image("managed.mjs", managed)
      writeFileSync(path.join(root, "lite-build.json"), JSON.stringify({ rune, launcher, plugin }))
      for (const mode of [
        "exact",
        "late",
        "withdraw",
        "verification",
        "legacy",
        "order",
        "overflow",
        "partial",
        "duplicate",
        "extra",
        "malformed",
        "broken",
        "death",
        "fragmented",
        "normal",
      ]) {
        const project = path.join(root, mode)
        mkdirSync(project)
        writeFileSync(path.join(project, "mode"), mode)
        const result = spawnSync(Bun.which("node"), [entry, root, project], {
          encoding: "utf8",
          env: { HOME: root, MODE: mode },
          timeout: 4000,
        })
        const permitted = mode === "fragmented" || mode === "normal"
        expect(result.status, mode + " " + result.stderr).toBe(permitted ? 0 : 78)
        expect(result.stdout.includes("Lite attached"), mode).toBe(permitted)
        expect(existsSync(path.join(project, "opened")), mode).toBe(permitted)
        expect(existsSync(path.join(project, "proposed")), mode).toBe(
          permitted || ["exact", "late", "withdraw", "extra", "malformed", "broken", "death"].includes(mode),
        )
        expect(result.stdout + result.stderr).not.toContain("合成用户")
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

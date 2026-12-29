import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pluginFiles } from "./plugin.mjs"

// Drive the real entry with a private image and a controlled monotonic clock.
// No OS sleep or account is needed to cross the boundary.
test.skipIf(process.platform === "win32")(
  "Lite shares the grant budget with its child and refuses a late start",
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
      const rune = image(
        "rune",
        `#!${Bun.which("node")}
console.log("ready-v2")
process.stdin.once("data", data => {
  require("node:fs").writeFileSync("label", "received")
  if (process.env.OPENCODE_STARTUP_MS !== "13000" || data.toString() !== '"fixture"\\n') process.exit(1)
  console.log("attached-v2")
  process.exit(0)
})`,
      )
      const launcher = image(
        "managed.mjs",
        `
import { createServer } from "node:http"
let now = 11000
Object.defineProperty(performance, "now", { value: () => now })
export const liteLog = () => {}
export const relay = () => createServer()
export const attach = async root => ({
  liteHome: root, user: { clerk_code: "fixture" }, grantRequested: 0,
  current: () => true, close() {}, async start() { now = Number(process.env.FINISH) }
})`,
      )
      writeFileSync(path.join(root, "lite-build.json"), JSON.stringify({ rune, launcher, plugin }))
      for (const finish of [24000, 24001, 23999]) {
        const result = spawnSync(Bun.which("node"), [entry, root, root], {
          encoding: "utf8",
          env: { HOME: root, FINISH: String(finish) },
          timeout: 4000,
        })
        expect(result.status, result.stderr).toBe(finish < 24000 ? 0 : 78)
        expect(result.stdout.includes("Lite attached")).toBe(finish < 24000)
        expect(existsSync(path.join(root, "label"))).toBe(finish < 24000)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

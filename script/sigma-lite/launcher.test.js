import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pluginFiles } from "./plugin.mjs"

test("Lite bounds image and PLM reads before importing the launcher", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "lite-")))
  try {
    const entry = path.join(root, "sigma-lite.mjs")
    copyFileSync(path.resolve(import.meta.dir, "../sigma-lite.mjs"), entry)
    mkdirSync(path.join(root, "sigma-plm/locales"), { recursive: true })
    const files = []
    function image(name, data) {
      const file = path.join(root, name)
      files.push(file)
      writeFileSync(file, data)
      return { path: name, sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex") }
    }
    const chunk = 256 * 1024
    const runes = [0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk + 3]
    for (const size of runes) {
      files.length = 0
      const rune = image("rune", Buffer.from(Uint8Array.from({ length: size }, (_, i) => i % 256)))
      const launcher = image("managed.mjs", 'console.log("imported"); process.exit(0)')
      const plugin = Object.fromEntries(
        pluginFiles.map((name, i) => [name, image("sigma-plm/" + name, Buffer.alloc(i, 255)).sha256]),
      )
      writeFileSync(path.join(root, "lite-build.json"), JSON.stringify({ rune, launcher, plugin }))
      for (const failure of size ? [""] : ["", "open", "read"]) {
        const probe = path.resolve(import.meta.dir, "../../packages/desktop-electron/test/fixture/bounded.mjs")
        const result = spawnSync("node", ["--import", probe, entry, root], {
          encoding: "utf8",
          env: { ...process.env, HOME: root, IMAGES: files.join("|"), FAIL: failure },
        })
        expect(result.stderr).not.toContain("AssertionError")
        expect(result.status).toBe(failure ? 78 : 0)
        expect(result.stdout.trim()).toBe(failure ? "" : "imported")
      }
    }
  } finally {
    rmSync(root, { recursive: true })
  }
})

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

test.skipIf(process.platform !== "darwin")("enrolled shortcuts launch Node directly in the selected account", () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "lite-")))
  const resources = path.join(home, "Resources")
  const stage = path.join(resources, "sigma-lite")
  const shortcut = path.join(resources, "SigmaAgents Lite.command")
  const desktop = path.join(home, "Library/Application Support/ai.opencode.desktop")
  try {
    mkdirSync(stage, { recursive: true })
    mkdirSync(path.join(home, "MacOS"))
    copyFileSync(path.resolve(import.meta.dir, "../sigma-lite.command"), shortcut)
    writeFileSync(path.join(home, "MacOS/SigmaAgents"), "#!/bin/sh\necho unexpected-account-host\n", { mode: 0o700 })
    writeFileSync(
      path.join(stage, "node"),
      '#!/bin/sh\ntest -z "$THAPE_SSO_BEARER_API_KEY" || exit 1\nprintf "%s\\n" "$@"\n',
      { mode: 0o700 },
    )
    for (const dir of [desktop, path.join(desktop, "accounts/active")]) {
      const root = path.join(dir, "managed")
      mkdirSync(root, { recursive: true })
      writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: "fixture", scope: crypto.randomUUID() }))
      // A completed enrollment also seals legacy import. This alone does not mean signed out.
      writeFileSync(path.join(root, "legacy-closed"), "")
      writeFileSync(path.join(root, "enrolled-" + crypto.randomUUID()), "")
      const result = spawnSync("/bin/sh", [shortcut], {
        env: { HOME: home, PATH: "/bin:/usr/bin", THAPE_SSO_BEARER_API_KEY: "fixture" },
        encoding: "utf8",
      })
      expect(result.status).toBe(0)
      expect(result.stdout.trim().split("\n")).toEqual([path.join(stage, "sigma-lite.mjs"), root])
    }
  } finally {
    rmSync(home, { recursive: true })
  }
})

import { expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pluginFiles } from "./plugin.mjs"

import { sigmaService } from "../../packages/desktop-electron/src/shared/sigma.mjs"

test("the bundled Lite launcher can locate the active profile and request first-use enrollment", () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-account-")))

  try {
    const stage = path.join(base, "sigma-lite")
    mkdirSync(stage)
    execFileSync("bun", [
      "build",
      "--target=node",
      "--outfile",
      path.join(stage, "managed.mjs"),
      path.resolve(import.meta.dir, "../../packages/desktop-electron/src/main/service/managed.ts"),
    ])

    const image = "fixture"
    const sha256 = new Bun.CryptoHasher("sha256").update(image).digest("hex")
    const adapter = { path: "sigma-mac", sha256 }
    const service = { path: "../" + sigmaService(false), sha256 }
    for (const file of [adapter.path, service.path]) writeFileSync(path.join(stage, file), image)
    writeFileSync(
      path.join(stage, "lite-build.json"),
      JSON.stringify({
        version: "0.0.0-dev-1234",
        appID: "ai.opencode.desktop",
        target: "darwin-arm64",
        runtime: { path: "node", sha256 },
        adapter,
        service,
      }),
    )

    // Exercise the packaged macOS account layout on every test host.
    const result = spawnSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict"
          import { mkdirSync } from "node:fs"
          import path from "node:path"
          Object.defineProperty(process, "platform", { value: "darwin" })
          Object.defineProperty(process, "arch", { value: "arm64" })
          const { accountDesktop, AccountRequired, attach } = await import("./managed.mjs")
          const base = path.dirname(process.cwd())
          assert.equal(accountDesktop(base), base)
          mkdirSync(path.join(base, "accounts"))
          const desktop = path.join(base, "accounts", "active")
          assert.equal(accountDesktop(base), desktop)
          await assert.rejects(attach(path.join(desktop, "managed"), process.cwd()), AccountRequired)
        `,
      ],
      { cwd: stage, encoding: "utf8" },
    )

    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
  } finally {
    rmSync(base, { recursive: true })
  }
})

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

test.skipIf(process.platform !== "darwin")(
  "the shortcut waits for one account request and preserves other exits",
  () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "Lite 测试 ")))
    const resources = path.join(home, "Resources")
    const stage = path.join(resources, "sigma-lite")
    const shortcut = path.join(resources, "SigmaAgents Lite.command")
    try {
      mkdirSync(stage, { recursive: true })
      mkdirSync(path.join(home, "MacOS"))
      copyFileSync(path.resolve(import.meta.dir, "../sigma-lite.command"), shortcut)
      writeFileSync(
        path.join(home, "MacOS/SigmaAgents"),
        '#!/bin/sh\ntest "$THAPE_SSO_BEARER_API_KEY" = fixture || exit 1\necho "$@"\nexit "$HELPER"\n',
        { mode: 0o700 },
      )
      writeFileSync(
        path.join(stage, "node"),
        `#!/bin/sh
test -z "$THAPE_SSO_BEARER_API_KEY" || exit 1
test "$1" = "$HOME/Resources/sigma-lite/sigma-lite.mjs" || exit 1
echo "$2"
if [ "$2" = --attach ]; then exit 0; fi
exit "$(cat "$HOME/status")"
`,
        { mode: 0o700 },
      )
      for (const [args, initial, helper, status, trace] of [
        [[], 0, 0, 0, ["--shortcut"]],
        [[], 78, 0, 78, ["--shortcut"]],
        [[], 79, 0, 79, ["--shortcut"]],
        [[], 76, 0, 0, ["--shortcut", "--sigma-lite-enroll", "--attach"]],
        [[], 76, 2, 2, ["--shortcut", "--sigma-lite-enroll"]],
        [[], 76, 75, 75, ["--shortcut", "--sigma-lite-enroll"]],
        [[], 76, 78, 78, ["--shortcut", "--sigma-lite-enroll"]],
        [["--logout"], 76, 0, 76, ["--logout"]],
        [["--reset-account"], 76, 0, 76, ["--reset-account"]],
      ]) {
        writeFileSync(path.join(home, "status"), String(initial))
        const result = spawnSync("/bin/sh", [shortcut, ...args], {
          env: { HOME: home, PATH: "/bin:/usr/bin", THAPE_SSO_BEARER_API_KEY: "fixture", HELPER: String(helper) },
          encoding: "utf8",
        })
        expect(result.stderr).toBe("")
        expect(result.status).toBe(status)
        expect(result.stdout.trim().split("\n")).toEqual(trace)
      }
    } finally {
      rmSync(home, { recursive: true })
    }
  },
)

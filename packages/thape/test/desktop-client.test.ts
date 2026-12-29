import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Exercise Node's real Agent, macOS peer checks and inherited lease in one disposable host.
test.skipIf(process.platform !== "darwin")(
  "managed relay isolates admitted replies and honors concurrent denial",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "relay-")))
    const lease = openSync(path.join(root, "lease"), "wx")
    try {
      const build = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "relay.mjs")],
        target: "node",
      })
      const result = spawnSync(realpathSync(Bun.which("node")!), ["--input-type=module"], {
        input: await build.outputs[0].text(),
        cwd: root,
        stdio: ["pipe", "pipe", "pipe", lease],
        encoding: "utf8",
        timeout: 10000,
      })
      expect(result.status, result.stderr || result.error?.message).toBe(0)
    } finally {
      closeSync(lease)
      rmSync(root, { recursive: true, force: true })
    }
  },
  15000,
)

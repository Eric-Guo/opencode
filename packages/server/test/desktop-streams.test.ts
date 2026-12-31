import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { closeSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"

// Native peer checks use macOS lsof. Run the HTTP server and relay with Node's actual socket and Agent semantics.
test.skipIf(process.platform !== "darwin")(
  "enrollment loss cuts both bound Lite and Full renderer event streams",
  async () => {
    await using dir = await tmpdir("desktop-streams-")
    const root = dir.path
    const scope = crypto.randomUUID()
    mkdirSync(path.join(root, "data/opencode"), { recursive: true })
    writeFileSync(path.join(root, "owner"), JSON.stringify({ scope, subject: "fixture" }))
    writeFileSync(path.join(root, "identity"), '#!/bin/sh\nexec /bin/ps -p "$2" -o ppid=,lstart=,comm=\n', {
      mode: 0o700,
    })
    await Bun.build({
      entrypoints: [path.join(import.meta.dir, "fixture/desktop-streams.mjs")],
      outdir: root,
      naming: "[name].mjs",
      target: "node",
      loader: { ".md": "text", ".txt": "text" },
      // The parser's UMD entry uses relative requires that need its original directory.
      plugins: [
        {
          name: "jsonc",
          setup(build) {
            build.onResolve({ filter: /^jsonc-parser$/ }, ({ path, importer }) => ({
              path: Bun.resolveSync(path, importer),
              external: true,
            }))
          },
        },
      ],
    })
    const lease = openSync(path.join(root, "data/opencode/lite-" + scope + ".db.owner"), "wx")
    try {
      const result = spawnSync(
        realpathSync(Bun.which("node")!),
        ["desktop-streams.mjs", path.join(import.meta.dir, "fixture/desktop-reader.mjs")],
        {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root },
          stdio: ["ignore", "pipe", "pipe", lease],
          encoding: "utf8",
          timeout: 20_000,
        },
      )
      expect(result.status, result.error?.message ?? result.stderr).toBe(0)
    } finally {
      closeSync(lease)
    }
  },
  // Bundling the server for Node and verifying process ownership on multiple real sockets.
  30_000,
)

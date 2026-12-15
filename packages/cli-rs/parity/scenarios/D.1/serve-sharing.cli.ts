import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { command } from "../../cli/client"
import { defineCli } from "../../cli/run"
import { env } from "./ts"

export default defineCli({
  args: [],
  env: {
    ...env,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_FFF: "1",
    OPENCODE_FILEWATCHER_DISABLE: "1",
  },
  command: (side) => ["bun", "--no-install", import.meta.path, ...command(side, ["serve", "--allow-remote-audio"])],
  timeout: 45_000,
  validate(record) {
    if (record.exit !== 0 || !record.stdout.includes("workspace sharing ready")) return "workspace owner check failed"
  },
})

// Run inside P-CLI's isolated work directory. The owner rejects symlinks, including /tmp on macOS.
if (import.meta.main) {
  const shared = path.join(await realpath("."), "shared files")
  const lock = path.join(shared, "worker.lock")
  const ready = `workspace sharing ready at ${shared}\n`
  const password = crypto.randomUUID()
  const server = Bun.spawn(
    [...Bun.argv.slice(2), "--workspace-sharing", shared, "--hostname", "127.0.0.1", "--port", "0"],
    {
      env: { ...process.env, OPENCODE_PASSWORD: password },
      stdout: "pipe",
      stderr: "inherit",
      timeout: 30_000,
      killSignal: "SIGKILL",
    },
  )
  try {
    const decoder = new TextDecoder()
    let output = ""
    for await (const chunk of server.stdout) {
      output += decoder.decode(chunk, { stream: true })
      if (output.includes(ready)) break
    }
    process.stdout.write(output.replaceAll(shared, "<sharing>"))
    const url = output.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)\n/)?.[1]
    assert(url && output.includes(ready))
    assert.equal((await Bun.file(path.join(lock, "owner.json")).json()).pid, server.pid)
    // Releasing a nonexistent recording tests authentication without ever starting a recorder.
    const release = `${url}/api/audio/recording/nonexistent/release`
    const authorization = "Basic " + btoa("opencode:" + password)
    const denied = await fetch(release, { method: "POST" })
    const allowed = await fetch(release, { method: "POST", headers: { authorization } })
    console.log("anonymous release", denied.status, "authenticated release", allowed.status)
    assert.equal(denied.status, 401)
    assert.equal(allowed.status, 409)
  } finally {
    if (server.exitCode === null) server.kill("SIGINT")
    await server.exited
  }
  assert.equal(server.exitCode, 130)
  assert(!existsSync(lock))
}

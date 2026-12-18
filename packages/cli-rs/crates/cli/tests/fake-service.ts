import { appendFile, rename, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { provenance } from "../../../../client/src/service-provenance.ts"
import { windowsStarted } from "../../../../client/src/service-windows.ts"

const root = process.env.SERVICE_SANDBOX!
const log = join(root, "log")
const registration = join(root, "state/opencode/service-local.json")
const command = process.argv.slice(2).join(" ")
await appendFile(log, command + "\n")
if (command === "service set remote true") {
  if (process.env.FAIL_TUNNEL) {
    process.stderr.write("tunnel failed\n")
    process.exit(4)
  }
  const dir = join(root, "data/opentunnel/default")
  await Bun.write(
    join(dir, "tunnel.json"),
    JSON.stringify({
      hostname: "t1.tunnel.test",
      id: "t",
      certificateExpiry: "2099-01-01T00:00:00.000Z",
    }),
  )
  for (const name of ["token", "private-key.pem", "certificate.pem", "chain.pem"]) {
    await Bun.write(join(dir, name), name === "chain.pem" ? "" : "x")
  }
  const file = Bun.file(join(root, "config/opencode/service-local.json"))
  const config = (await file.exists()) ? await file.json() : {}
  await Bun.write(file, JSON.stringify({ ...config, remote: { route: "r0ute" } }))
  process.exit(0)
}
if (command !== "serve --service") process.exit(9)

const id = crypto.randomUUID()
const urls = (process.env.FAKE_URLS ?? "").split(",").filter(Boolean)
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    await appendFile(log, `${process.pid} ${request.method} ${path}\n`)
    if (path === "/api/info")
      return Response.json({
        version: "fake",
        pid: process.pid,
        urls: [...urls, server.url.origin],
        paths: { tmp: "/tmp" },
      })
    if (path === "/api/experimental/persistent-pty/shutdown") return new Response(null, { status: 204 })
    if (path === "/api/pair") return Response.json({ code: "CODE7", expires_in: 300 })
    if (path === "/api/config") return Response.json([])
    return new Response(null, { status: 404 })
  },
})
process.on("SIGTERM", async () => {
  await appendFile(log, `${process.pid} SIGTERM\n`)
  if (
    (
      await Bun.file(registration)
        .json()
        .catch(() => undefined)
    )?.id === id
  )
    await rm(registration)
  process.exit(0)
})
await writeFile(
  registration + ".tmp",
  JSON.stringify({
    id,
    version: "fake",
    url: server.url.origin,
    pid: process.pid,
    password: "private",
    provenance: await provenance(),
    windowsStarted: await windowsStarted(),
  }),
)
await rename(registration + ".tmp", registration)

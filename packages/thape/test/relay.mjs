import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { ready, privateRelay } from "../src/desktop-client"
import { enrollment } from "../src/managed"

const root = process.cwd()
mkdirSync("state/opencode", { recursive: true })
writeFileSync("owner", JSON.stringify({ scope: randomUUID(), subject: "fixture" }))
writeFileSync("enrolled-" + randomUUID(), "")
const owner = enrollment(root)
const info = { pid: process.pid, version: "fixture", id: randomUUID() }
const grant = {
  status: "verified",
  instance: info.id,
  scope: owner.scope,
  generation: randomUUID(),
  attachment: "fixture",
}
const held = new Map()
let writes = 0
let confirmations = 0
const attempt = randomUUID()
const upstream = createServer((req, res) => {
  res.setHeader("cache-control", "no-store")
  if (req.url === "/api/info") return res.end(JSON.stringify(info))
  if (req.url === "/_desktop/presence") {
    if (req.method === "POST") {
      assert.equal(req.headers["x-sigma-protocol"], "2")
      assert.equal(req.headers["x-sigma-generation"], grant.generation)
      assert.equal(req.headers["x-sigma-attachment"], grant.attachment)
      assert.equal(req.headers["x-sigma-attempt"], attempt)
      confirmations++
      // A lost reply must leave a healthy relay usable.
      return res.destroy()
    }
    res.setHeader("x-sigma-attempt", attempt)
    res.write("rea")
    return setImmediate(() => res.write("dy\n"))
  }
  if (held.has(req.url)) {
    if (req.method === "POST") writes++
    return held.get(req.url).resolve(res)
  }
  assert.equal(req.url, "/_desktop/grant")
  res.end(JSON.stringify(grant))
})
upstream.listen(0, "127.0.0.1")
await once(upstream, "listening")
const service = await ready(
  info,
  upstream.address().port,
  process.execPath,
  "",
  { ...owner, lease: root + "/lease" },
  owner.current,
  "fixture",
)
let lock
await service.start(root, (reason) => {
  lock = reason
})
const server = privateRelay(service, () => process.pid)
server.listen(0, "127.0.0.1")
await once(server, "listening")

async function hold(url, method = "GET") {
  const barrier = Promise.withResolvers()
  held.set(url, barrier)
  const result = fetch("http://127.0.0.1:" + server.address().port + url, { method })
    .then(async (res) => [res.status, await res.text()])
    .catch(() => "lost")
  return { response: await barrier.promise, result }
}

try {
  const privateURL = "http://127.0.0.1:" + server.address().port + "/_desktop/presence"
  assert.equal((await fetch(privateURL, { method: "POST" })).status, 404)
  const events = await hold("/api/events")
  events.response.writeHead(200, { "content-type": "text/event-stream" })
  events.response.write("data: first\n\n")
  const prompt = await hold("/api/prompt", "POST")
  const read = await hold("/api/read")
  events.response.destroy()
  assert.equal(await events.result, "lost")
  prompt.response.writeHead(202).end("accepted")
  read.response.end("history")
  assert.deepEqual(await prompt.result, [202, "accepted"])
  assert.deepEqual(await read.result, [200, "history"])
  assert.equal(writes, 1)
  assert.equal(confirmations, 1)

  const denied = await hold("/api/denied")
  held.set("/_desktop/grant", Promise.withResolvers())
  const recovery = service.recover()
  const check = await held.get("/_desktop/grant").promise
  denied.response.writeHead(401).end()
  assert.equal(await denied.result, "lost")
  check.end(JSON.stringify(grant))
  assert.equal(await recovery, false)
  assert.equal(lock, "denied")
} finally {
  service.close()
  server.close()
  server.closeAllConnections()
  upstream.close()
  upstream.closeAllConnections()
}

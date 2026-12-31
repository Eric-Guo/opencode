import assert from "node:assert/strict"
import { once } from "node:events"
import { get } from "node:http"
import { createInterface } from "node:readline"

// The child gets the v4 handoff and the renderer token over IPC, never the service password.
const [input] = await once(process, "message")
const { binding, permission, relay, renderer } = input
const base = "http://127.0.0.1:" + binding.port
const authorization = "Lite " + binding.proof + "." + binding.scope + "." + binding.generation

async function open(url, auth) {
  const call = get(url, { headers: { authorization: auth, "accept-encoding": "identity" } })
  const [response] = await once(call, "response")
  assert.equal(response.statusCode, 200)
  return response
}

async function events(url, auth) {
  const response = await open(url + "/api/event", auth)
  assert.match(response.headers["content-type"], /^text\/event-stream/)
  let closed
  response.once("close", () => {
    closed = process.hrtime.bigint()
  })
  const lines = createInterface({ input: response })[Symbol.asyncIterator]()
  return async (type) => {
    try {
      for (;;) {
        const line = await lines.next()
        if (line.done) break
        if (!line.value.startsWith("data: ")) continue
        const event = JSON.parse(line.value.slice(6))
        if (event.type === type) return event.id
      }
    } catch (error) {
      if (error.code !== "ECONNRESET") throw error
    }
    assert(!type, `Stream ended before ${type}`)
    return closed ?? process.hrtime.bigint()
  }
}

const presence = await open(base + "/_desktop/presence", authorization)
const ack = createInterface({ input: presence })
ack.on("error", (error) => assert.equal(error.code, "ECONNRESET"))
assert.deepEqual(await once(ack, "line"), ["ready"])
const attempt = presence.headers["x-sigma-attempt"]
const headers = { authorization, "x-sigma-attempt": attempt }
const post = (path, extra) => fetch(base + path, { method: "POST", headers: { ...headers, ...extra } })
assert.equal((await post("/_desktop/lite", { "x-sigma-permission": permission })).status, 200)
assert.equal((await post("/_desktop/presence")).status, 200)
assert.equal((await post("/_desktop/presence", { "x-sigma-attempt": "stale" })).status, 409)
const lite = await events(base, authorization)
const full = await events(relay, renderer)
await Promise.all([lite("server.connected"), full("server.connected")])
process.send("connected")
const ids = await Promise.all([lite("installation.update-available"), full("installation.update-available")])
assert(ids[0] && ids[0] === ids[1])
assert.equal((await fetch(base + "/api/info", { headers })).status, 200)
process.send("delivered")
const times = await Promise.all([lite(), full()])
process.send(times.map(String))
assert.equal((await fetch(base + "/api/info", { headers })).status, 403)
process.disconnect()

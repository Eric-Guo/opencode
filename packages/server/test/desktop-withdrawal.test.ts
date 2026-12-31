import { enrollment } from "@opencode/thape/managed"
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { HttpServer } from "effect/http"
import { randomUUID } from "node:crypto"
import { linkSync, renameSync, rmSync, watch, writeFileSync } from "node:fs"
import path from "node:path"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { observeEnrollment, superviseGrant } from "../src/desktop-grant"
import { ServerProcess } from "../src/process"

const verified = { status: "verified" as const, subject: "fixture", hidden: [] }
const presence = "/_desktop/presence"
const issued = Schema.decodeUnknownSync(
  Schema.Struct({
    status: Schema.Literal("verified"),
    attachment: Schema.NonEmptyString,
    generation: Schema.NonEmptyString,
  }),
)

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, expected: string) {
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes(expected)) {
    const next = await reader.read()
    if (next.done) throw new Error(`Stream ended before ${expected}`)
    text += decoder.decode(next.value, { stream: true })
  }
}

// Use the production profile check without a Windows credential adapter.
const live = process.platform === "darwin" ? it.live : it.live.skip

const serve = Effect.fnUntraced(function* (root: string) {
  const owner = enrollment(root)!
  let checks = 0
  let now = 0
  const grant = superviseGrant(
    Date.now(),
    randomUUID(),
    owner.scope,
    verified,
    owner.current,
    () => owner.retire("/usr/bin/false"),
    async () => {
      checks++
      return verified
    },
  )
  yield* Effect.addFinalizer(() => Effect.sync(grant.dispose))
  // Only the events explicitly emitted by the test can reach this observer.
  const silent = yield* tmpdirScoped()
  const watcher = watch(silent.path)
  const observed = observeEnrollment(root, owner.id, grant, { open: () => watcher, now: () => now, wall: () => 0 })
  const password = randomUUID()
  const server = yield* ServerProcess.start(
    {
      hostname: "127.0.0.1",
      port: 0,
      password,
      database: { path: ":memory:" },
      models: { fetch: false },
      fetch: async () => new Response(null, { status: 404 }),
      fs: { filewatcher: false },
      config: { directory: root, project: false, content: "{}" },
    },
    {
      grant: { ...observed, scope: owner.scope, idle: () => false, catalog: undefined },
      onListen: () => Effect.succeed(Effect.void),
    },
  )
  const request = (url: string, method = "GET", headers: Record<string, string> = {}) =>
    fetch(new URL(url, HttpServer.formatAddress(server.address)), {
      method,
      headers: {
        authorization: "Basic " + btoa("opencode:" + password),
        "accept-encoding": "identity",
        "x-sigma-protocol": "2",
        ...headers,
      },
    })
  const opening = issued(yield* Effect.promise(async () => (await request("/_desktop/grant", "POST")).json()))
  const attachment = { "x-sigma-attachment": opening.attachment, "x-sigma-generation": opening.generation }
  const response = yield* Effect.promise(() => request(presence, "GET", attachment))
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  yield* Effect.promise(() => readUntil(reader, "ready\n"))
  const confirm = () =>
    request(presence, "POST", { ...attachment, "x-sigma-attempt": response.headers.get("x-sigma-attempt")! })
  expect((yield* Effect.promise(confirm)).status).toBe(200)
  const info = async () => {
    const result = await request("/api/info")
    await result.text()
    return result.status
  }
  expect(yield* Effect.promise(info)).toBe(200)
  return {
    grant,
    server,
    reader,
    info,
    confirm,
    request,
    attachment,
    checks: () => checks,
    notify: (name: string) => watcher.emit("change", "rename", name),
    tick(time: number) {
      now = time
      observed.onRegistrationCheck(5000)
    },
  }
})

for (const change of ["atomic", "recreate", "duplicate", "valid"]) {
  for (const trigger of change === "valid" ? ["registration"] : ["request", "presence", "event", "registration"]) {
    live(`managed HTTP and open streams after ${change} via ${trigger}`, () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const name = "enrolled-" + randomUUID()
        const marker = path.join(root, name)
        const sibling = "enrolled-" + randomUUID()
        writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: verified.subject, scope: randomUUID() }))
        writeFileSync(marker, "")
        const saved = path.join(root, "saved")
        if (change === "atomic") linkSync(marker, saved)
        const old = yield* serve(root)
        const events = yield* Effect.promise(() => old.request("/api/event"))
        expect(events.status).toBe(200)
        const stream = events.body!.getReader()
        yield* Effect.promise(() => readUntil(stream, "server.connected"))
        // No client cancellation or timeout until the control has finished. A reset
        // counts only after grant loss, with the server shutdown checked separately.
        const reset = (error: unknown) => {
          if (old.grant.signal.aborted && error instanceof Error && "code" in error && error.code === "ECONNRESET")
            return "reset"
          throw error
        }
        const end = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
          while (true) {
            const chunk = await reader.read()
            if (chunk.done) return old.grant.signal.aborted
          }
        }

        const closed = Promise.allSettled(
          (change === "valid" ? [] : [old.reader, stream]).map((reader) => end(reader).catch(reset)),
        )
        if (change === "atomic") {
          writeFileSync(path.join(root, "new"), "")
          renameSync(path.join(root, "new"), marker)
        }
        if (change === "recreate") {
          rmSync(marker)
          writeFileSync(marker, "")
        }
        if (change === "duplicate") writeFileSync(path.join(root, sibling), "")
        expect(old.grant.signal.aborted).toBe(false)
        if (trigger === "event") old.notify(change === "duplicate" ? sibling : name)
        if (trigger === "registration") {
          old.tick(59_999)
          old.notify("unrelated")
          expect(old.grant.signal.aborted).toBe(false)
          old.tick(60_000)
        }
        if (change === "valid") {
          yield* old.server.updateAvailable("2.0.0")
          yield* Effect.promise(() => readUntil(stream, "installation.update-available"))
          expect((yield* Effect.promise(old.confirm)).status).toBe(200)
          expect(yield* Effect.promise(old.info)).toBe(200)
          expect(old.grant.signal.aborted).toBe(false)
          expect(old.checks()).toBe(1)
          yield* Effect.promise(() => Promise.all([old.reader.cancel(), stream.cancel()]))
          return
        }
        if (trigger === "request" || trigger === "presence") {
          const first =
            trigger === "request" ? old.info : async () => (await old.request(presence, "GET", old.attachment)).status
          expect([403, "reset"]).toContain(yield* Effect.promise(() => first().catch(reset)))
        }
        expect(old.grant.signal.aborted).toBe(true)
        yield* old.server.shutdown
        for (const result of yield* Effect.promise(() => closed)) {
          if (result.status === "rejected") throw result.reason
          expect([true, "reset"]).toContain(result.value)
        }
        const denied = async () => {
          expect(old.grant.read().status).toBe("missing")
          expect(await old.info()).toBe(403)
          expect((await old.request(presence, "GET", old.attachment)).status).toBe(403)
          expect(old.checks()).toBe(1)
        }
        yield* Effect.promise(denied)
        if (change === "duplicate") rmSync(path.join(root, sibling))
        if (change === "atomic") renameSync(saved, marker)
        expect(enrollment(root)?.id).toBe(name.slice(9))
        yield* Effect.promise(denied)
        rmSync(marker)
        writeFileSync(path.join(root, sibling), "")
        const fresh = yield* serve(root)
        expect(fresh.checks()).toBe(1)
        expect((yield* Effect.promise(() => fresh.request(presence, "GET", old.attachment))).status).toBe(409)
        yield* Effect.promise(() => fresh.reader.cancel())
      }),
    )
  }
}

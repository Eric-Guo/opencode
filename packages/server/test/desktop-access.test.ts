import { OpenCode } from "@opencode/client/promise"
import { expect } from "bun:test"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import path from "node:path"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const managed = Effect.fnUntraced(function* (
  password: string,
  clientPassword: string,
  options: { database?: string; content?: string } = {},
) {
  const tmp = yield* tmpdirScoped("opencode-desktop-")
  const state = { active: true, remote: false, external: true }
  const status = () => ({ status: state.active ? "verified" : "expired" })
  const server = yield* ServerProcess.start(
    {
      hostname: "127.0.0.1",
      port: 0,
      password,
      database: { path: options.database ?? ":memory:" },
      models: { fetch: false },
      // Creating the first session can trigger provider discovery. Keep it offline.
      fetch: async () => new Response(null, { status: 404 }),
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false, content: options.content ?? "{}" },
    },
    {
      grant: {
        scope: "test",
        signal: new AbortController().signal,
        read: status,
        allowClient: () => state.external,
        renew: async () => status(),
        pulse: () => {},
        idle: () => false,
        catalog: undefined,
        clientPassword,
        remote: (method) =>
          Effect.sync(() => {
            if (method !== "GET") state.remote = method === "PUT"
            return state.remote
          }),
      },
      onListen: () => Effect.succeed(Effect.void),
    },
  )
  const base = HttpServer.formatAddress(server.address)
  const headers = (key?: string) => (key ? { authorization: "Basic " + btoa("opencode:" + key) } : undefined)
  const client = (key?: string) => OpenCode.make({ baseUrl: base, headers: headers(key) })
  const request = (path: string, key?: string, method = "GET") =>
    Effect.promise(() => fetch(new URL(path, base), { method, headers: headers(key) }))
  const pair = Effect.fnUntraced(function* (key: string) {
    const { code } = yield* Effect.promise(() => client(key).server.pair())
    const { token } = yield* Effect.promise(() => client().server.connect({ code }))
    expect((yield* request("/auth/connect/" + code)).status).toBe(401)
    return token
  })
  return { state, request, client, pair }
})

it.live("external access can expire independently and only the instance can control the desktop", () =>
  Effect.gen(function* () {
    const { state, request, pair, client } = yield* managed("instance", "client")
    expect((yield* request("/api/info", "instance")).status).toBe(200)
    expect((yield* request("/api/info", "client")).status).toBe(200)
    expect((yield* request("/api/info", "wrong")).status).toBe(401)
    expect((yield* request("/_desktop/grant", "client", "POST")).status).toBe(401)
    expect((yield* request("/_desktop/grant", "instance", "POST")).status).toBe(200)
    expect((yield* request("/_desktop/remote", "client", "PUT")).status).toBe(401)
    expect(state.remote).toBe(false)
    expect((yield* request("/_desktop/remote", "instance", "PUT")).status).toBe(200)
    expect(state.remote).toBe(true)
    const token = yield* pair("client")
    expect((yield* request("/api/info", token)).status).toBe(200)
    expect((yield* request("/_desktop/grant", token)).status).toBe(401)
    expect((yield* request("/_desktop/grant", token, "POST")).status).toBe(401)
    expect((yield* request("/_desktop/remote", token, "DELETE")).status).toBe(401)
    expect((yield* request("/_desktop/remote", "instance", "DELETE")).status).toBe(200)
    expect(state.remote).toBe(false)
    const pending = yield* Effect.promise(() => client("instance").server.pair())
    state.external = false
    expect((yield* request("/_desktop/grant", "instance")).status).toBe(200)
    expect((yield* request("/api/info", "instance")).status).toBe(200)
    expect((yield* request("/api/info", "client")).status).toBe(403)
    expect((yield* request("/api/info", token)).status).toBe(403)
    expect((yield* request("/auth/connect/" + pending.code)).status).toBe(403)
    state.external = true
    state.active = false
    expect((yield* request("/api/info", "client")).status).toBe(403)
    expect((yield* request("/api/info", token)).status).toBe(403)
    expect((yield* request("/_desktop/remote", "instance", "PUT")).status).toBe(403)
  }),
)

it.live("one pairing reopens the same conversation after a restart but expires on new enrollment", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-history-")
    const database = path.join(tmp.path, "history.db")
    const { token, sessionID } = yield* Effect.scoped(
      Effect.gen(function* () {
        const first = yield* managed("first", "same-login", { database })
        const session = yield* Effect.promise(() =>
          first.client("first").session.create({ title: "Desktop history", location: { directory: tmp.path } }),
        )
        return { token: yield* first.pair("first"), sessionID: session.id }
      }),
    )
    const reboot = yield* managed("reboot", "same-login", { database })
    for (const key of [token, "same-login"]) {
      const session = yield* Effect.promise(() => reboot.client(key).session.get({ sessionID }))
      expect(session.title).toBe("Desktop history")
    }
    expect((yield* reboot.request("/api/info", "first")).status).toBe(401)
    const next = yield* managed("new-user", "next-login")
    expect((yield* next.request("/api/info", token)).status).toBe(401)
  }),
)

it.live("denying remote access blocks saved mobile sessions and client passwords while keeping desktop access", () =>
  Effect.gen(function* () {
    const first = yield* managed("first", "same-login")
    const token = yield* first.pair("first")
    const deny = JSON.stringify({ policies: [{ action: "experimental.server.pair", resource: "*", effect: "deny" }] })
    const { request } = yield* managed("desktop", "same-login", { content: deny })
    expect((yield* request("/api/info", "desktop")).status).toBe(200)
    expect((yield* request("/api/pair", "desktop", "POST")).status).toBe(403)
    expect((yield* request("/api/info", token)).status).toBe(403)
    expect((yield* request("/api/info", "same-login")).status).toBe(403)
  }),
)

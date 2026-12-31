import { NodeHttpServerRequest } from "@effect/platform-node"
import { Effect, Option, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { IncomingMessage } from "node:http"
import { ServerAuth } from "./auth"
import type { liteGrant } from "./lite"
import { LiteRequest, authorizedRequest } from "./middleware/authorization"
import type { Transform } from "./process"

type App = ReturnType<Transform>

export function managedLite(
  lite: ReturnType<typeof liteGrant>,
  password: string,
  routes: App,
  rawRequestURL: (raw: string) => URL | undefined,
): App {
  const desktop = ServerAuth.Config.of({ password: Option.some(password), username: "opencode" })
  const headers = { "cache-control": "no-store" }
  const deny = (status = 403) => HttpServerResponse.empty({ status, headers })
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const method = request.method
    const path = request.url
    const bind = path === "/_desktop/lite" && method === "PUT"
    if (!bind && !request.headers.authorization?.startsWith("Lite ")) return yield* routes
    const raw = NodeHttpServerRequest.toIncomingMessage(request)
    if (
      !(raw instanceof IncomingMessage) ||
      request.headers.origin !== undefined ||
      request.headers["sec-fetch-site"] !== undefined ||
      request.headers.upgrade !== undefined ||
      request.headers["x-sigma-lite"] !== undefined
    )
      return deny()
    if (bind) {
      if (request.headers["x-sigma-handoff"] !== "4" || !(yield* authorizedRequest(request, desktop))) return deny()
      const result = yield* Effect.promise(() => lite.bind(raw).catch(() => undefined))
      return result ? HttpServerResponse.jsonUnsafe(result, { headers }) : deny()
    }
    const client = yield* Effect.promise(() => lite.admit(raw).catch(() => null))
    if (!client) return deny(client === null ? 503 : 403)
    const attempt = request.headers["x-sigma-attempt"] ?? ""
    if (path === "/_desktop/lite") {
      const state =
        method === "GET"
          ? client.check()
          : method === "POST"
            ? client.activate(request.headers["x-sigma-permission"] ?? "", attempt)
            : undefined
      return state ? HttpServerResponse.jsonUnsafe(state, { headers }) : deny()
    }
    if (path === "/_desktop/presence") {
      if (method === "POST")
        return client.confirm(attempt) ? HttpServerResponse.empty({ headers, status: 200 }) : deny(409)
      if (method !== "GET") return deny()
      const connection = yield* Effect.acquireRelease(Effect.sync(client.present), (handle) =>
        Effect.sync(() => handle?.release()),
      )
      if (!connection) return deny(409)
      return HttpServerResponse.stream(Stream.make("ready\n").pipe(Stream.concat(Stream.never), Stream.encodeText), {
        headers: { ...headers, "x-sigma-attempt": connection.attempt },
        contentType: "application/octet-stream",
      })
    }
    const url = rawRequestURL(path)
    const remote = path === "/_desktop/remote" && ["GET", "PUT", "DELETE"].includes(method)
    if (
      !client.live() ||
      !url ||
      url.searchParams.has("auth_token") ||
      (!remote &&
        (!url.pathname.startsWith("/api/") ||
          /^\/api\/(?:experimental\/(?:browser\/tunnel|nexus\/pair)|admin|service)(?:\/|$)/i.test(url.pathname)))
    )
      return deny()
    // Pass request-local authority, never a synthesized service password. The
    // same router, remote policy and Authorization middleware still run.
    const answer = yield* routes.pipe(Effect.provideService(LiteRequest, request.source))
    return client.live() ? answer : deny(503)
  })
}

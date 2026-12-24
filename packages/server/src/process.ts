import type { MyTodo } from "@opencode/core/my-todo"
export * as ServerProcess from "./process"

import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node"
import { NodeHttpCompression, NodeStream } from "@effect/platform-node-shared"
import { CodeModeJob } from "@opencode/core/codemode/job"
import { Job } from "@opencode/core/job"
import { Automation } from "@opencode/core/automation"
import { Bus } from "@opencode/core/bus"
import { Devices } from "@opencode/core/device"
import { BrowserTunnelGateway } from "@opencode/core/experimental/browser-tunnel/index"
import { P2p } from "@opencode/core/machine/p2p"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionSearchBuild } from "@opencode/core/session/search-build"
import { DatabaseProcessOwner } from "@opencode/core/database/process-owner"
import { hasDeviceDirectUpgrade, hasDeviceFileTicketURL, isPairJoinURL } from "@opencode/protocol/groups/device"
import { hasBrowserTunnelUpgrade } from "@opencode/protocol/groups/experimental/browser-tunnel"
import { hasMcpClientTicketURL } from "@opencode/protocol/groups/mcp"
import { hasPersistentPtyConnectTicketURL } from "@opencode/protocol/groups/persistent-pty"
import { hasPtyConnectTicketURL } from "@opencode/protocol/groups/pty"
import { isPairingConnectURL } from "@opencode/protocol/groups/server"
import { InstallationEvent } from "@opencode/schema/installation-event"
import { join } from "node:path"
import type { NexusRuntime } from "@opencode/nexus-runtime"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Session } from "@opencode/core/session"
import { Global } from "@opencode/util/global"
import { Cause, Context, Effect, Exit, Latch, Layer, Option, Ref, Scope, Stream } from "effect"
import { HttpBody, HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse, UrlParams } from "effect/http"
import { NetAddress } from "effect/net"
import { createServer, IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import { ServerAuth } from "./auth"
import { isAllowedCorsOrigin } from "./cors"
import type { manageRetirement } from "./desktop-grant"
import type { liteGrant } from "./lite"
import { DeviceP2p, DevicesFlag } from "./handlers/device"
import {
  LiteRequest,
  fromLite,
  resolvePrincipal,
  authorizedRequest,
  classifyBasicCredential,
  p2pPrincipalFromRequest,
  unauthorizedResponse,
} from "./middleware/authorization"
import { etagMiddleware } from "./middleware/etag"
import type { ServerOptions } from "./options"
import { RemoteAccess } from "./remote-access"
import { RequestSite } from "./request-site"
import { REDACTED_URL_PARAMS, withoutParentSpan, withRedactedPairingSpans } from "./request-tracing"
import { createRoutes } from "./routes"
import { ServerInfo } from "./server-info"
import { Status } from "./service-status"
import { DeviceStreamTracker } from "./stream-tracker"
import { AudioRecording } from "./audio"
import { AudioRecordingNode } from "./audio-node"

export interface Lifecycle<E = never, R = never> {
  readonly grant?: {
    readonly lite?: ReturnType<typeof liteGrant>
    readonly scope: string
    readonly clientPassword?: string
    readonly remote?: (method: "GET" | "PUT" | "DELETE") => Effect.Effect<boolean, unknown>
    readonly allowClient: (socket: Socket) => boolean
    readonly read: () => { readonly status: string }
    readonly renew: () => Promise<{ readonly status: string }>
    readonly present: (attachment: string, generation: string) => { attempt: string; release: () => void } | undefined
    readonly confirm: (attachment: string, generation: string, attempt: string) => boolean
    readonly dispose: () => void
    readonly idle: () => boolean
    readonly retireWhenIdle?: ReturnType<typeof manageRetirement>["retireWhenIdle"]
    readonly signal: AbortSignal
    readonly catalog: typeof MyTodo.Catalog.Service
  }
  readonly onListen: (
    address: NetAddress.SocketAddress,
    shutdown: Effect.Effect<void>,
  ) => Effect.Effect<Effect.Effect<void>, E, R>
}

type App = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>

export type Transform = (app: App) => App

const errorResponseLogger = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const redactedUrl = ServerAuth.redactPairingUrl(request.url)
    if (redactedUrl === request.url) {
      return yield* HttpMiddleware.logger(
        Effect.tap(app, (response) =>
          response.status < 400 ? HttpMiddleware.withLoggerDisabled(Effect.void) : Effect.void,
        ),
      )
    }
    const exit = yield* Effect.exit(app)
    const redacted = request.modify({ url: redactedUrl })
    return yield* HttpMiddleware.logger(
      Effect.tap(exit, (response) =>
        response.status < 400 ? HttpMiddleware.withLoggerDisabled(Effect.void) : Effect.void,
      ),
    ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, redacted))
  }),
)

// Strip browser-only `Origin` and `Sec-Fetch-*` headers on authenticated `opencode-http/1` P2P streams
// before RequestSite and CORS checks run.
const stripP2pBrowserHeaders = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (p2pPrincipalFromRequest(request) === undefined) return yield* app
    const filtered: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.headers)) {
      const lower = key.toLowerCase()
      if (lower === "origin" || lower.startsWith("sec-fetch-")) continue
      if (typeof value === "string") filtered[key] = value
    }
    return yield* app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request.modify({ headers: filtered as never })),
    )
  }),
)

// Extends Effect's default compressible set with application/x-tar so plugin GUI bundles compress over the wire.
const COMPRESSIBLE_TYPES = new Set([
  "application/json",
  "application/javascript",
  "application/xml",
  "image/svg+xml",
  "application/wasm",
  "application/x-tar",
])

function isCompressible(contentType: string) {
  const semi = contentType.indexOf(";")
  const media = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return media.startsWith("text/") || COMPRESSIBLE_TYPES.has(media) || media.endsWith("+json") || media.endsWith("+xml")
}

const acceptEncodingMember = /^([a-z0-9!#$%&'*+.^_`|~-]+)(?:;q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/

function acceptsExplicitGzip(header: string | undefined) {
  if (header === undefined) return false
  let quality: number | undefined
  for (const part of header.split(",")) {
    const member = part
      .trim()
      .toLowerCase()
      .replace(/[ \t]*;[ \t]*/g, ";")
    if (member === "") continue
    const match = acceptEncodingMember.exec(member)
    if (match === null) return false
    if (match[1] === "gzip") quality = match[2] === undefined ? 1 : Number(match[2])
  }
  return quality !== undefined && quality > 0
}

function varyWithAcceptEncoding(vary: string | undefined) {
  if (vary === undefined) return "Accept-Encoding"
  const members = vary.split(",").map((member) => member.trim().toLowerCase())
  return members.includes("*") || members.includes("accept-encoding") ? vary : `${vary}, Accept-Encoding`
}

function isEventStream(contentType: string | undefined) {
  if (contentType === undefined) return false
  const semi = contentType.indexOf(";")
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase() === "text/event-stream"
}

// `/api/event` sets `Cache-Control: no-transform` so proxies do not buffer it, which also causes
// `HttpMiddleware.compression()` to skip it. Compress explicitly with gzip + `Z_SYNC_FLUSH` (only
// when the client explicitly accepts `gzip`, never `*` or `br` alone) while preserving `no-transform`.
const compressEventStream = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const response = yield* app
    if (request.method !== "GET" || rawRequestURL(request.url)?.pathname !== "/api/event") return response
    const body = response.body
    if (response.status !== 200 || body._tag !== "Stream") return response
    if (response.headers["content-encoding"] !== undefined) return response
    const contentType = response.headers["content-type"] ?? body.contentType
    if (!isEventStream(contentType)) return response
    const vary = varyWithAcceptEncoding(response.headers["vary"])
    if (!acceptsExplicitGzip(request.headers["accept-encoding"])) {
      return HttpServerResponse.setHeader(response, "vary", vary)
    }
    const compressed = HttpBody.stream(
      NodeStream.pipeThroughDuplex(body.stream, {
        evaluate: () => NodeHttpCompression.compressTransform("gzip", { level: 6 }),
      }),
      contentType,
    )
    return HttpServerResponse.setHeaders(
      HttpServerResponse.removeHeader(HttpServerResponse.setBody(response, compressed), "content-length"),
      {
        "content-encoding": "gzip",
        vary,
      },
    )
  }),
)

export const start = Effect.fn("ServerProcess.start")(function* <E = never, R = never>(
  options: ServerOptions,
  lifecycle?: Lifecycle<E, R>,
  transform?: Transform,
  remoteURLs?: () => ReadonlyArray<string>,
) {
  const scope = yield* Scope.fork(yield* Scope.Scope)
  return yield* startScoped(options, lifecycle, transform, remoteURLs).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
  )
})

const startScoped = Effect.fnUntraced(function* <E = never, R = never>(
  options: ServerOptions,
  lifecycle?: Lifecycle<E, R>,
  transform?: Transform,
  remoteURLs?: () => ReadonlyArray<string>,
) {
  const password = options.password
  if (!password) return yield* Effect.fail(new Error("Missing server password"))
  // Acquire first so the lease outlives registration, request draining, execution cleanup, and database close.
  const database = {
    ...options.database,
    path: yield* DatabaseProcessOwner.acquire(options.database?.path).pipe(
      Effect.provideService(Global.Service, Global.make()),
    ),
  }
  const hostname = options.hostname ?? "127.0.0.1"
  const port = Option.fromNullishOr(options.port)
  const shutdown = yield* Latch.make()
  const status = yield* Status.make()
  const bound = yield* listen({ hostname, port })
  const localURLs = () => {
    const address = bound.server.address()
    if (address === null || typeof address === "string") return []
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address
    return ServerInfo.connectionURLs(`http://${host}:${address.port}`, hostname)
  }
  const urls = () => [...localURLs(), ...(remoteURLs?.() ?? [])]
  const application = yield* Ref.make(Option.none<App>())
  const devicesRef = yield* Ref.make(Option.none<Devices.Interface>())
  const devicesEnabledRef = yield* Ref.make(Option.none<Effect.Effect<boolean>>())
  const streamTrackerRef = yield* Ref.make(Option.none<DeviceStreamTracker.Interface>())
  const deviceP2pRef = yield* Ref.make(Option.none<DeviceP2p.Interface>())
  let serverReady = false
  const routes = dispatch(
    password,
    status,
    application,
    devicesRef,
    devicesEnabledRef,
    options.app?.version ?? "unknown",
    urls,
    Global.Path.tmp,
    lifecycle?.grant,
  )
  const app = lifecycle?.grant?.lite ? managedLite(lifecycle.grant.lite, password, routes) : routes
  // Request fibers may continue inbound trace context, but must not inherit the server startup parent.
  yield* bound.http
    .serve(
      (transform ? transform(app) : app).pipe(
        RequestSite.middleware(options),
        compressEventStream,
        etagMiddleware,
        HttpMiddleware.compression({ compressible: isCompressible }),
        HttpMiddleware.cors({
          allowedOrigins: (origin) => isAllowedCorsOrigin(origin, options),
          exposedHeaders: ["etag", "vary"],
          maxAge: 86_400,
        }),
        stripP2pBrowserHeaders,
      ),
      errorResponseLogger,
    )
    .pipe(
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.provideService(UrlParams.CurrentRedactedNames, REDACTED_URL_PARAMS),
      withRedactedPairingSpans,
      withoutParentSpan,
    )
  if (lifecycle)
    yield* lifecycle.onListen(bound.http.address, shutdown.open.pipe(Effect.asVoid)).pipe(
      Effect.flatMap((cleanup) =>
        Effect.addFinalizer(() => Scope.close(bound.scope, Exit.void).pipe(Effect.andThen(cleanup))),
      ),
      Effect.uninterruptible,
    )

  const parentScope = yield* Scope.Scope
  const applicationScope = yield* Scope.fork(parentScope)
  const p2pTesting = yield* P2p.Testing
  yield* Effect.addFinalizer(() =>
    status.beginStopping.pipe(
      Effect.andThen(
        Effect.sync(() => {
          serverReady = false
        }),
      ),
      Effect.andThen(Ref.set(application, Option.none())),
      Effect.andThen(Ref.set(devicesRef, Option.none())),
      Effect.andThen(Ref.set(devicesEnabledRef, Option.none())),
      Effect.andThen(
        Ref.get(deviceP2pRef).pipe(Effect.flatMap((p2p) => (Option.isSome(p2p) ? p2p.value.shutdown() : Effect.void))),
      ),
      Effect.andThen(
        Ref.get(streamTrackerRef).pipe(
          Effect.flatMap((tracker) =>
            Option.isSome(tracker) ? Effect.sync(() => void tracker.value.closeAll()) : Effect.void,
          ),
        ),
      ),
      Effect.andThen(Effect.sync(() => bound.server.closeAllConnections())),
    ),
  )

  // Retire the listener through the normal owner shutdown path as well as
  // dropping streams. A locked listener cannot answer discovery or renew.
  const grant = lifecycle?.grant
  if (grant) {
    // A withdrawal before publication had no registration to notify.
    if (grant.read().status !== "verified") return yield* Effect.fail(new Error("Managed enrollment unavailable"))
    const lost = Effect.callback<void>((resume) => {
      const revoke = () => resume(Effect.void)
      if (grant.signal.aborted) return revoke()
      grant.signal.addEventListener("abort", revoke, { once: true })
      return Effect.sync(() => grant.signal.removeEventListener("abort", revoke))
    })
    yield* lost.pipe(
      Effect.andThen(Ref.set(application, Option.none())),
      Effect.andThen(Effect.sync(() => bound.server.closeAllConnections())),
      Effect.andThen(shutdown.open),
      Effect.forkScoped,
    )
  }

  // Built without the startup span: route handlers and background fibers capture this context, and would
  // otherwise nest every request and session turn for the life of the process under one trace.
  const boot = Effect.gen(function* () {
    let runtime: Promise<NexusRuntime> | undefined
    const storage = join(Global.Path.data, "nexus-runtime")
    const get = () =>
      (runtime ??= (async () => {
        const { NexusRuntime, hostTools } = await import("@opencode/nexus-runtime")
        const nexus = new NexusRuntime(
          storage,
          hostTools(Context.get(context, LocationServiceMap.Service), Context.get(context, Session.Service)),
        )
        await nexus.restore()
        return nexus
      })().catch((cause) => {
        runtime = undefined
        throw cause
      }))
    const context = yield* Layer.buildWithScope(
      createRoutes(
        {
          ...options,
          database,
          password,
        },
        urls,
        [
          AudioRecording.node.replace(
            AudioRecordingNode.layer(
              {
                nativeAddonPath: process.env.OPENCODE_AUDIO_RECORDER_PATH,
                maxDurationMs: options.audio?.maxDurationMs,
                remoteEnvironmentHint: options.audio?.remoteEnvironmentHint,
              },
              grant?.scope,
            ).pipe(Layer.orDie),
          ),
        ],
        lifecycle ? { get } : undefined,
        grant?.catalog,
        grant?.clientPassword,
      ).pipe(Layer.provideMerge(NodeHttpServer.layerHttpServices)),
      applicationScope,
    )
    if (lifecycle) {
      yield* Scope.addFinalizer(
        applicationScope,
        Effect.promise(async () => {
          await (await runtime?.catch(() => undefined))?.close()
        }),
      )
      if (grant) yield* Context.get(context, SessionRestart.Service).parkSuspendedSessions
      else yield* installRestartContinuity(context).pipe(Effect.provideService(Scope.Scope, applicationScope))
    }
    // Automations run from any server process (`service`, `opencode serve`, or `--standalone`); the table holds all their state.
    yield* Effect.forkIn(Context.get(context, Automation.Service).run, applicationScope)
    // Likewise the one-time session search build, once a location has sqlite_fts on.
    yield* Effect.forkIn(Context.get(context, SessionSearchBuild.Service).run, applicationScope)
    const boundAddress = bound.server.address()
    if (boundAddress && typeof boundAddress !== "string") {
      const gateway = Context.get(context, BrowserTunnelGateway.Service)
      yield* gateway.addReservedLocalPort(boundAddress.port)
      yield* Scope.addFinalizer(applicationScope, gateway.removeReservedLocalPort(boundAddress.port))
    }
    const devices = Context.get(context, Devices.Service)
    const devicesFlag = Context.get(context, DevicesFlag.Service)
    const streamTracker = Context.get(context, DeviceStreamTracker.Service)
    const deviceP2p = Context.get(context, DeviceP2p.Service)
    yield* Ref.set(devicesRef, Option.some(devices))
    yield* Ref.set(devicesEnabledRef, Option.some(devicesFlag.enabled))
    yield* Ref.set(streamTrackerRef, Option.some(streamTracker))
    yield* Ref.set(deviceP2pRef, Option.some(deviceP2p))

    // Attach blood-p2p ONLY in long-running ServerProcess.start (never in createEmbeddedRoutes, ServerFetch,
    // or ephemeral standalone/ACP servers). `attach` finishes the initial availability probe before `serverReady`
    // flips true while running the actual network bind in the background.
    if (!grant && options.p2p !== false) {
      // Parse P2P streams on a dedicated non-listening server with `httpAllowHalfOpen` so clients (such as iOS)
      // that half-close right after sending a request still get their response, while normal TCP connections on
      // `bound.server` still cancel in-flight requests when the client disconnects with FIN.
      const p2pServer = createServer()
      // `httpAllowHalfOpen` is supported by Node and Bun's `http.Server` but omitted from `@types/node`.
      Object.assign(p2pServer, { httpAllowHalfOpen: true })
      p2pServer.keepAliveTimeout = bound.server.keepAliveTimeout
      p2pServer.headersTimeout = bound.server.headersTimeout
      p2pServer.on("request", (req, res) => {
        bound.server.emit("request", req, res)
      })
      p2pServer.on("upgrade", (req, socket, head) => {
        if (!bound.server.emit("upgrade", req, socket, head)) socket.destroy()
      })
      yield* Scope.addFinalizer(
        applicationScope,
        Effect.sync(() => {
          p2pServer.closeAllConnections()
          p2pServer.close()
        }),
      )
      yield* deviceP2p
        .attach({
          emitConnection: (socket) => {
            p2pServer.emit("connection", socket)
          },
          isServerReady: () => serverReady,
        })
        .pipe(
          Effect.provideService(P2p.Testing, p2pTesting),
          Effect.provideService(Scope.Scope, applicationScope),
        )
    }

    yield* Ref.set(application, Option.some(Context.get(context, HttpRouter.HttpRouter).asHttpEffect()))
    serverReady = true
    if (grant?.retireWhenIdle) {
      const sessions = Context.get(context, Session.Service)
      const jobs = Context.get(context, Job.Service)
      yield* Effect.forkIn(
        grant.retireWhenIdle(jobs.executing, CodeModeJob.delivering, sessions.active),
        applicationScope,
      )
    }
    yield* status.ready

    const bus = Context.get(context, Bus.Service)
    return {
      address: bound.http.address,
      shutdown: shutdown.await,
      /** Why managed policy turns off remote access, if it does. */
      remoteAccessDenied: yield* RemoteAccess.make.pipe(Effect.provide(context)),
      updateAvailable: (version: string) =>
        bus.publish(InstallationEvent.UpdateAvailable, { version }).pipe(Effect.asVoid),
      updated: (version: string) => bus.publish(InstallationEvent.Updated, { version }).pipe(Effect.asVoid),
    }
  }).pipe(
    withoutParentSpan,
    Effect.catchCause((cause) => {
      if (!lifecycle || grant || Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
      return status.fail.pipe(
        Effect.andThen(
          Scope.close(applicationScope, Exit.failCause(cause)).pipe(
            Effect.catchCause((cleanupCause) =>
              Effect.logError("failed to clean up background service boot", { cause: cleanupCause }),
            ),
          ),
        ),
        Effect.andThen(Effect.logError("background service boot failed", { cause })),
        Effect.andThen(Effect.never),
      )
    }),
  )
  if (!lifecycle) return yield* boot
  return yield* Effect.raceFirst(boot, shutdown.await.pipe(Effect.andThen(Effect.interrupt)))
})

function listen(options: { readonly hostname: string; readonly port: Option.Option<number> }) {
  if (Option.isSome(options.port)) return bind(options.hostname, options.port.value)
  const next = (port: number): ReturnType<typeof bind> =>
    bind(options.hostname, port).pipe(
      Effect.catch((error) => (port < 65_535 && addressInUse(error) ? next(port + 1) : Effect.fail(error))),
    )
  return next(4096)
}

function bind(hostname: string, port: number) {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope
    const serverScope = yield* Scope.fork(parentScope)
    const server = createServer()
    // Both Bun and Node default to 5 s, causing TCP/TLS churn on relayed links; keep headersTimeout strictly higher.
    server.keepAliveTimeout = 60_000
    server.headersTimeout = 65_000
    return yield* Effect.gen(function* () {
      const http = yield* NodeHttpServer.make(() => server, { port, host: hostname })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))
      return { http, server, scope: serverScope }
    }).pipe(
      Effect.provideService(Scope.Scope, serverScope),
      Effect.onError((cause) => Scope.close(serverScope, Exit.failCause(cause))),
    )
  })
}

function addressInUse(error: unknown) {
  if (typeof error !== "object" || error === null || !("cause" in error)) return false
  const cause = error.cause
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EADDRINUSE"
}

function managedLite(lite: ReturnType<typeof liteGrant>, password: string, routes: App): App {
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

function dispatch(
  password: string,
  status: Status.Interface,
  application: Ref.Ref<Option.Option<App>>,
  devicesRef: Ref.Ref<Option.Option<Devices.Interface>>,
  devicesEnabledRef: Ref.Ref<Option.Option<Effect.Effect<boolean>>>,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
  grant?: Lifecycle["grant"],
): App {
  const desktop = ServerAuth.Config.of({ password: Option.some(password), username: "opencode" })
  const auth = grant?.clientPassword ? { ...desktop, clientPassword: grant.clientPassword } : desktop
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = rawRequestURL(request.url)
    const devices = Option.getOrUndefined(yield* Ref.get(devicesRef))
    const devicesOn = Option.getOrUndefined(yield* Ref.get(devicesEnabledRef))
    if (grant) {
      // The desktop owns grant renewal. A one-use pairing code is checked by the connect handler.
      const control = request.url === "/_desktop/grant"
      const presence = request.url === "/_desktop/presence"
      const remote = request.url === "/_desktop/remote"
      const connect = grant.clientPassword && request.method === "GET" && url && isPairingConnectURL(url)
      const privateRoute = control || presence || remote || !grant.clientPassword
      if (
        privateRoute &&
        !(yield* fromLite(request)) &&
        (yield* classifyBasicCredential(request, desktop)) !== "password"
      )
        return unauthorizedResponse(request)
      if (!privateRoute) {
        const principal = connect ? undefined : yield* resolvePrincipal(request, auth, devices, devicesOn)
        if (!connect && !principal) return unauthorizedResponse(request)
        if (
          (!principal || ServerAuth.isPairedPrincipal(principal)) &&
          !grant.allowClient(NodeHttpServerRequest.toIncomingMessage(request).socket)
        )
          return HttpServerResponse.empty({ status: 403 })
      }
      if (presence || control) {
        if (request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined)
          return HttpServerResponse.empty({ status: 403 })
        if (request.headers["x-sigma-protocol"] !== "2") return HttpServerResponse.empty({ status: 409 })
      }
      const attach = request.method === "POST" && control
      const fresh = attach ? yield* Effect.promise(grant.renew) : undefined
      const current = grant.read()
      const state = current.status === "verified" && fresh ? fresh : current
      const headers = { "cache-control": "no-store" }
      if (attach || (request.method === "GET" && control)) {
        return HttpServerResponse.jsonUnsafe(state, { headers })
      }
      if (state.status !== "verified") return HttpServerResponse.empty({ status: 403, headers })
      if (presence) {
        const attachment = request.headers["x-sigma-attachment"] ?? ""
        const generation = request.headers["x-sigma-generation"] ?? ""
        if (request.method === "POST") {
          const ok = grant.confirm(attachment, generation, request.headers["x-sigma-attempt"] ?? "")
          return HttpServerResponse.empty({ status: ok ? 200 : 409, headers })
        }
        if (request.method !== "GET") return HttpServerResponse.empty({ status: 405 })
        const connection = yield* Effect.acquireRelease(
          Effect.sync(() => grant.present(attachment, generation)),
          (handle) => Effect.sync(() => handle?.release()),
        )
        if (!connection) return HttpServerResponse.empty({ status: 409 })
        return HttpServerResponse.stream(Stream.make("ready\n").pipe(Stream.concat(Stream.never), Stream.encodeText), {
          headers: { ...headers, "x-sigma-attempt": connection.attempt },
          contentType: "application/octet-stream",
        })
      }
      if (remote && grant.remote) {
        const method = request.method
        if (method !== "GET" && method !== "PUT" && method !== "DELETE")
          return HttpServerResponse.empty({ status: 405 })
        return yield* grant.remote(method).pipe(
          Effect.map((enabled) => HttpServerResponse.jsonUnsafe(enabled, { headers })),
          Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 503, headers })),
        )
      }
    }
    const publicAudioStatus = request.method === "GET" && url?.pathname === "/api/audio/recording/status"
    const state = yield* status.current
    const app = yield* Ref.get(application)
    const ready = state.type === "ready" && Option.isSome(app) && devices !== undefined

    const directPairJoin = url !== undefined && request.method === "POST" && isPairJoinURL(url)
    const directWorkerUpgrade = hasDeviceDirectUpgrade(request)
    if (!ready) {
      if (url !== undefined && isPairingConnectURL(url)) return unavailable(state)
      if (directPairJoin || directWorkerUpgrade) return unavailable(state)
      if (p2pPrincipalFromRequest(request) !== undefined) return unavailable(state)
      const cred = yield* classifyBasicCredential(request, auth)
      if (cred === "password") {
        if (request.method === "GET" && url?.pathname === "/api/info") {
          return yield* infoResponse(status, version, urls, tmp)
        }
        return unavailable(state)
      }
      // Any non-password Basic credential gets 503 while booting so removed devices cannot slip through or see /api/info.
      if (cred === "other") return unavailable(state)
      return unauthorizedResponse(request)
    }

    const ticket =
      url !== undefined &&
      ((request.method === "GET" &&
        (hasPtyConnectTicketURL(url) || hasPersistentPtyConnectTicketURL(url) || hasMcpClientTicketURL(url))) ||
        ((request.method === "GET" || request.method === "HEAD") && hasDeviceFileTicketURL(url)))
    if (
      !(url !== undefined && isPairingConnectURL(url)) &&
      !grant &&
      !publicAudioStatus &&
      !ticket &&
      !hasBrowserTunnelUpgrade(request) &&
      !directPairJoin &&
      !directWorkerUpgrade &&
      !(yield* authorizedRequest(request, auth, devices, devicesOn))
    )
      return unauthorizedResponse(request)
    const response = yield* app.value
    if (grant && grant.read().status !== "verified") return HttpServerResponse.empty({ status: 403 })
    return response
  })
}

// Pre-router URL parsing must not normalize `..` or `//host`, nor allow `;` / `#` in the path portion before `?`,
// where FindMyWay splits query parameters differently from WHATWG URL.
function rawRequestURL(raw: string) {
  if (!raw.startsWith("/") || raw.startsWith("//")) return undefined
  const query = raw.indexOf("?")
  const pathname = query === -1 ? raw : raw.slice(0, query)
  if (/[;#\\]/.test(pathname) || pathname.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment)))
    return undefined
  return URL.parse(raw, "http://localhost") ?? undefined
}

const infoResponse = Effect.fnUntraced(function* (
  status: Status.Interface,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
) {
  const state = yield* status.current
  return HttpServerResponse.jsonUnsafe(
    { version, pid: process.pid, urls: urls(), paths: { tmp } },
    {
      status: state.type === "ready" ? 200 : state.type === "failed" ? 500 : 503,
      headers: state.type === "starting" || state.type === "stopping" ? { "retry-after": "1" } : undefined,
    },
  )
})

function unavailable(status: Status.State) {
  if (status.type === "failed")
    return HttpServerResponse.jsonUnsafe(
      {
        code: "service_failed",
        message: "The background service could not start.",
        action: "Run `opencode service restart` after checking the service logs.",
      },
      { status: 503 },
    )
  return HttpServerResponse.jsonUnsafe(
    { code: status.type === "stopping" ? "service_stopping" : "service_starting" },
    { status: 503, headers: { "retry-after": "1" } },
  )
}

/**
 * The managed server owns restart continuity: at boot it resumes Sessions whose execution claim was
 * never released. Claims are written when execution starts (see SessionExecution), so recovery covers
 * graceful restarts and unclean deaths alike — no shutdown hook participates.
 */
const installRestartContinuity = Effect.fnUntraced(function* (context: Context.Context<SessionRestart.Service>) {
  yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
    Effect.provideContext(context),
    withoutParentSpan,
    Effect.forkScoped,
  )
})

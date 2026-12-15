export * as ServerProcess from "./server-process"

import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION } from "./version"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rm, stat, utimes } from "node:fs/promises"
import path from "node:path"
import { Effect, FiberHandle, FileSystem, Option, Redacted, Schedule, Schema, Semaphore } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { Env } from "./env"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { claimHistory, databasePath } from "./database-path"
import { configDirectory } from "./config-directory"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly workspaceSharing?: string
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
  readonly allowRemoteAudio?: boolean
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
export const run = Effect.fnUntraced(function* (options: Options) {
  return yield* processEffect(options).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [Global.node.replace(Global.layerWith({ config: configDirectory() }))],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const processEffect = Effect.fnUntraced(function* (options: Options) {
  const inherited = process.env.OPENCODE_PTY_HANDOFF
  delete process.env.OPENCODE_PTY_HANDOFF
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default"
      const sharing =
        options.workspaceSharing !== undefined
          ? yield* Effect.gen(function* () {
              const { FileSharing } = yield* Effect.promise(() => import("./services/workspace-sharing/owner"))
              return yield* Effect.acquireRelease(
                Effect.tryPromise(() => FileSharing.acquire(options.workspaceSharing!, process.cwd())),
                (lease) => Effect.promise(() => lease.release()),
              )
            })
          : undefined
      const registrationFile = options.mode === "service" ? yield* ServiceConfig.registrationFile() : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port =
        options.port ??
        config.port ??
        (sharing ? 0 : options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      const managed = process.env.SIGMA_LITE_ROOT
      const findIncumbent =
        managed === undefined && registrationFile !== undefined && port !== undefined
          ? Service.incumbent({ file: registrationFile, url: serviceURL(hostname, port) })
          : undefined
      if (findIncumbent !== undefined && (yield* findIncumbent) !== undefined) return
      // Older Desktop builds launch the service without its saved environment. This covers variables read at runtime;
      // startup-only ones such as NODE_EXTRA_CA_CERTS must already be in the spawn environment.
      if (managed !== undefined && config.env)
        return yield* Effect.fail(new Error("Managed desktop cannot load saved environment overrides"))
      Object.assign(process.env, ServiceConfig.processEnv(config.env))
      // Keep a package-manager or curl install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed(global.home))
        yield* RetainedImage.retain(global.cache, "service")
      const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
      const environmentPassword = yield* Env.password
      // Keep credentials out of the environment inherited by tools.
      if (options.mode === "stdio" || managed !== undefined) {
        delete process.env.OPENCODE_PASSWORD
        delete process.env.OPENCODE_SERVER_PASSWORD
      }
      const password =
        options.mode === "service"
          ? (!managed && config.password) || randomBytes(32).toString("base64url")
          : environmentPassword
            ? Redacted.value(environmentPassword)
            : randomBytes(32).toString("base64url")
      if (!password) return yield* Effect.fail(new Error("Missing server password"))
      const instanceID = randomUUID()
      const grant = yield* Effect.gen(function* () {
        if (managed === undefined) return
        if (
          !managed ||
          options.mode !== "service" ||
          hostname !== "127.0.0.1" ||
          !config.port ||
          port !== config.port ||
          OPENCODE_CHANNEL !== "dev"
        )
          return yield* Effect.fail(new Error("Managed desktop requires a private loopback service"))
        const { desktopGrant } = yield* Effect.promise(() => import("@opencode/server/desktop-grant"))
        const grant = yield* Effect.acquireRelease(
          Effect.tryPromise(() => desktopGrant(managed, instanceID)),
          (grant) => Effect.sync(grant.dispose),
        )
        const access = ServiceConfig.desktopAccess(
          config,
          grant.enrollment,
          environmentPassword && Redacted.value(environmentPassword),
        )
        return { ...grant, access, clientPassword: access.password }
      })
      const database = grant?.database ?? databasePath(global.data)
      const transform = grant ? undefined : yield* WebUi.handler()
      const remote = {
        urls: [] as ReadonlyArray<string>,
        change: (_method: "GET" | "PUT" | "DELETE"): Effect.Effect<boolean, unknown> =>
          Effect.fail(new Error("Service is starting")),
      }
      const launch = Effect.gen(function* () {
        // Ephemeral `--stdio` servers (ACP and `--standalone`) and a second local server sharing the same DB
        // must not bind P2P and evict the primary server's relay login.
        let p2p = !grant && options.mode !== "stdio"
        let p2pLease: { readonly release: () => Promise<void> } | undefined
        if (p2p && database !== ":memory:") {
          const lease = yield* Effect.tryPromise(() => tryAcquireP2pLock(database)).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("failed to acquire P2P owner lock; skipping P2P bind", { cause }).pipe(
                Effect.as(undefined),
              ),
            ),
          )
          if (lease === undefined) {
            p2p = false
            yield* Effect.logInfo("another local server already owns P2P for this database; skipping P2P bind")
          } else {
            p2pLease = lease
          }
        }
        const heldLease = p2pLease
        const releaseLease = heldLease
          ? Effect.promise(() => heldLease.release()).pipe(Effect.ignore)
          : Effect.void
        const started = yield* start(
          {
            app: {
              name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
              version: OPENCODE_VERSION,
              channel: OPENCODE_CHANNEL,
            },
            hostname,
            port,
            cors: options.cors ?? config.cors,
            audio: { allowRemote: options.allowRemoteAudio },
            password: grant?.password ?? password,
            p2p,
            pty: { handoff },
            simulation: truthy(process.env.OPENCODE_SIMULATE),
            database: { path: database },
            models: {
              url: process.env.OPENCODE_MODELS_URL,
              file: process.env.OPENCODE_MODELS_PATH,
              fetch: !truthy(process.env.OPENCODE_DISABLE_MODELS_FETCH),
            },
            config: {
              directory: configDirectory(),
              user: Global.Path.config,
              defaults: process.env.OPENCODE_CONFIG_DEFAULTS_DIR,
              project: !truthy(
                process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
              ),
              // Config reads .claude only for skills; CLAUDE.md is gated under instructions.
              claude: !(
                truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
                truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
              ),
              file: process.env.OPENCODE_CONFIG,
              content: process.env.OPENCODE_CONFIG_CONTENT,
            },
            instructions: {
              claude: !(
                truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
                truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)
              ),
            },
            windows: {
              gitbash: process.env.OPENCODE_GIT_BASH_PATH,
            },
            fs: {
              filewatcher: !truthy(
                process.env.OPENCODE_FILEWATCHER_DISABLE ??
                  process.env.OPENCODE_DISABLE_FILEWATCHER ??
                  process.env.OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER,
              ),
              fff:
                process.env.OPENCODE_DISABLE_FFF === undefined
                  ? process.platform !== "win32"
                  : !truthy(process.env.OPENCODE_DISABLE_FFF),
            },
          },
          registrationFile === undefined
            ? undefined
            : {
                grant: grant && { ...grant, remote: (method) => remote.change(method) },
                onListen: (address, shutdown) =>
                  Effect.gen(function* () {
                    const registrationInterval = process.env.OPENCODE_TEST_HOME
                      ? Number(process.env.OPENCODE_SERVICE_REGISTRATION_INTERVAL_MS)
                      : Number.NaN
                    if (grant) yield* grant.access.save
                    const cleanup = yield* ServiceRegistration.register({
                      address,
                      password: grant ? undefined : password,
                      id: instanceID,
                      file: registrationFile,
                      shutdown,
                      grant,
                      checkInterval:
                        Number.isFinite(registrationInterval) && registrationInterval > 0
                          ? registrationInterval
                          : undefined,
                    })
                    if (!grant && !config.password) yield* ServiceConfig.password(password)
                    return cleanup
                  }),
              },
          transform,
          () => remote.urls,
        ).pipe(Effect.onError(() => releaseLease))
        if (p2pLease) yield* Effect.addFinalizer(() => releaseLease)
        return started
      })
      const server = yield* claimHistory(database).pipe(
        Effect.andThen(launch),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (!grant && registrationFile !== undefined && error instanceof Error && error.name === "ProcessOwnerBusy") {
              if (!(yield* recognizeIncumbent(registrationFile))) return yield* Effect.fail(error)

              return
            }

            if (findIncumbent === undefined || !addressInUse(error)) return yield* Effect.fail(error)
            const bindTimeout = process.env.OPENCODE_TEST_HOME
              ? Number(process.env.OPENCODE_SERVICE_BIND_TIMEOUT_MS)
              : Number.NaN
            const deadline = Date.now() + (Number.isFinite(bindTimeout) && bindTimeout > 0 ? bindTimeout : 15_000)
            while (Date.now() < deadline) {
              const found = yield* findIncumbent.pipe(Effect.timeoutOption(deadline - Date.now()))
              if (Option.isSome(found) && found.value !== undefined) return
              yield* Effect.sleep("100 millis")
              if (Date.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              // Another startup contender can briefly hold the database lease between failed binds.
              const server = yield* launch.pipe(
                Effect.catchIf(
                  (error) => addressInUse(error) || (error instanceof Error && error.name === "ProcessOwnerBusy"),
                  () => Effect.void,
                ),
              )
              if (server !== undefined) return server
            }
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            const range =
              port === undefined || owner !== undefined ? undefined : yield* PortOwner.reserved(port, hostname)
            return yield* Effect.fail(
              new Error(
                range === undefined
                  ? `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                    PortOwner.remedy(owner)
                  : `Managed service port ${port} on ${hostname} is in a range Windows reserves (${range}). ` +
                    "Configure another port with `opencode service set port <port>` and start the service again.",
                { cause: error },
              ),
            )
          }),
        ),
      )
      if (server === undefined) return
      if (registrationFile !== undefined && (grant || config.remote) && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        const tunnel = yield* FiberHandle.make()
        const open = (route: string) => {
          const connection = RemoteTunnel.run({
            route,
            target,
            onURL: (url) => {
              remote.urls = url === undefined ? [] : [url]
            },
          })
          if (!grant) return FiberHandle.run(tunnel, connection)
          if (!grant.remoteValid()) return Effect.void
          const expired = Effect.callback<void>((resume) => {
            const cancel = grant.watchTunnel(() => resume(Effect.void))
            if (cancel) return Effect.sync(cancel)
          })
          return FiberHandle.run(tunnel, Effect.raceFirst(expired, connection))
        }
        const saved = grant ? grant.access.remote : config.remote
        if (saved) {
          const denied = yield* server.remoteAccessDenied
          yield* denied !== undefined
            ? Effect.logError(`${denied}; not starting the remote access tunnel`)
            : open(saved.route)
        }
        if (grant) {
          // Desktop owns the running service. Change its tunnel without replacing the database owner.
          const lock = yield* Semaphore.make(1)
          const context = yield* Effect.context<FileSystem.FileSystem | Global.Service>()
          remote.change = (method) =>
            Effect.gen(function* () {
              if (method === "GET")
                return Option.isSome(yield* FiberHandle.get(tunnel)) && !!(yield* ServiceConfig.read()).remote
              if (method === "DELETE") {
                yield* FiberHandle.clear(tunnel)
                yield* ServiceConfig.disableRemote()
                return false
              }
              const denied = yield* server.remoteAccessDenied
              if (denied) return yield* Effect.fail(new Error(denied))
              yield* RemoteTunnel.ensure()
              if (!(yield* Effect.promise(grant.verifyRemote)) || (yield* server.remoteAccessDenied))
                return yield* Effect.fail(new Error("Desktop remote access unavailable"))
              const route = yield* ServiceConfig.remote()
              yield* FiberHandle.clear(tunnel)
              yield* open(route)
              return true
            }).pipe(lock.withPermits(1), Effect.provide(context))
        }
      }
      const url = HttpServer.formatAddress(server.address)
      console.log(options.mode === "stdio" ? JSON.stringify({ url }) : `server listening on ${url}`)
      if (foreground && !environmentPassword && !sharing) console.log(`server password ${password}`)
      if (sharing) {
        const { FileSharing } = yield* Effect.promise(() => import("./services/workspace-sharing/owner"))
        const { cliAdapter } = yield* Effect.promise(() => import("./services/workspace-sharing/executor"))
        yield* Effect.acquireRelease(
          Effect.tryPromise(() =>
            FileSharing.start(sharing, cliAdapter({ url, auth: { type: "basic", username: "opencode", password } })),
          ),
          (worker) => Effect.promise(() => worker.stop()),
        )
        console.log(`workspace sharing ready at ${sharing.root}`)
      }
      return yield* options.mode === "service"
        ? server.shutdown
        : options.mode === "stdio"
          ? waitForStdinClose()
          : Effect.never
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
})

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM"
  }
}

const P2P_LOCK_STALE_MS = 30_000
const P2P_LOCK_HEARTBEAT_MS = 10_000
const decodeP2pLock = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, token: Schema.String })),
)

async function tryAcquireP2pLock(
  dbPath: string,
): Promise<{ readonly release: () => Promise<void> } | undefined> {
  // Keep the lock next to the database so separate state dirs sharing one DB still coordinate,
  // and stopping the managed service leaves `global.state` empty.
  await mkdir(path.dirname(dbPath), { recursive: true })
  const lockPath = `${dbPath}.p2p.lock`
  const token = randomUUID()
  const payload = JSON.stringify({ pid: process.pid, token })

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx", 0o600)
      try {
        await handle.writeFile(payload, "utf8")
      } finally {
        await handle.close()
      }
      const heartbeat = setInterval(() => {
        const now = new Date()
        void utimes(lockPath, now, now).catch(() => undefined)
      }, P2P_LOCK_HEARTBEAT_MS)
      heartbeat.unref()
      return {
        release: async () => {
          clearInterval(heartbeat)
          const current = await readFile(lockPath, "utf8").catch(() => undefined)
          if (current === payload) await rm(lockPath, { force: true }).catch(() => undefined)
        },
      }
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
        throw error
      }
      const [existing, info] = await Promise.all([
        readFile(lockPath, "utf8").catch(() => undefined),
        stat(lockPath).catch(() => undefined),
      ])
      if (existing === undefined) continue
      const parsed = decodeP2pLock(existing)
      // Ignore our own PID (e.g. a container restarting as PID 1) and reclaim locks whose heartbeat went stale
      // after a crash or reboot recycled the PID to an unrelated process.
      const fresh = info !== undefined && Date.now() - info.mtimeMs <= P2P_LOCK_STALE_MS
      if (Option.isSome(parsed) && parsed.value.pid !== process.pid && isPidAlive(parsed.value.pid) && fresh) {
        return undefined
      }
      await rm(lockPath, { force: true }).catch(() => undefined)
    }
  }
  return undefined
}

const recognizeIncumbent = Effect.fnUntraced(function* (file: string) {
  const found = yield* Service.incumbent({ file }).pipe(
    Effect.filterOrFail((value) => value !== undefined),
    Effect.retry(Schedule.spaced("100 millis")),
    Effect.timeoutOption("15 seconds"),
  )
  return Option.isSome(found)
})

function serviceURL(hostname: string, port: number) {
  return ServiceRegistration.localURL(hostname, port)
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}

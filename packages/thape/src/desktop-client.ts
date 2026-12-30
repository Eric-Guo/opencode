import { execFile, spawnSync } from "node:child_process"
import { lstatSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs"
import { Agent, createServer, request, type IncomingMessage } from "node:http"
import { connect, type Socket } from "node:net"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { Effect, Option, Schema, Semaphore } from "effect"
import type { enrollment } from "./managed.js"
import { DesktopAuthError } from "./sso.js"

const windows = process.platform === "win32"
const host = "127.0.0.1"

export class VerificationError extends Error {
  constructor(
    readonly check: string,
    readonly elapsedMs?: number,
  ) {
    super("Managed authority changed")
  }
}

const uuid = Schema.String.check(Schema.isUUID())

const processFields = {
  url: Schema.String,
  windowsStarted: Schema.optional(Schema.String),
  pid: Schema.Int.check(Schema.isGreaterThan(1)),
}

export const previousRegistration = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct(processFields)))

export function snapshot(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || (!windows && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
    throw new Error("Invalid SigmaAgents registration")
  return readFileSync(file, "utf8")
}

export const registration = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ ...processFields, id: uuid, version: Schema.String })),
)

const health = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, version: Schema.String })),
)

const grant = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        status: Schema.Literal("verified"),
        scope: uuid,
        instance: uuid,
        generation: uuid,
        attachment: Schema.optional(Schema.NonEmptyString),
      }),
      Schema.Struct({
        status: Schema.Literals(["denied", "rejected", "expired", "unavailable", "mismatch", "missing"]),
      }),
    ]),
  ),
)

const key = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const handoff = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("verified"),
      scope: uuid,
      instance: uuid,
      generation: uuid,
      proof: key,
      permission: key,
    }),
  ),
)

const exec = promisify(execFile)

async function command(cancel: AbortSignal | undefined, file: string, ...args: string[]) {
  // An explicit abort distinguishes a helper timeout from a failed identity check.
  const timeout = AbortSignal.timeout(750)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  const result = await exec(file, args, { signal, windowsHide: true })

  return result.stdout.trim()
}

async function lsof(cancel: AbortSignal | undefined, pid: number, ...args: string[]) {
  const result = await command(cancel, "/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), ...args)

  return result.split("\n")
}

// Rune opens many sockets at once during restore. Bound concurrent peer helpers.
const peers = Semaphore.makeUnsafe(4)

// Null means confirmed departure. A timeout or unreadable process is
// inconclusive and must never transfer an occupied profile to another writer.
export function processIdentity(adapter: string, pid: number) {
  const result = spawnSync(adapter, ["identity", String(pid)], {
    timeout: 750,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (result.status === 3) return null
  if (result.status === 0) return result.stdout.trim()
}

export function peer(adapter: string, pid: number, socket: Socket, cancel?: AbortSignal) {
  const check = Effect.tryPromise(async () => {
    if (socket.destroyed || socket.localAddress !== host || socket.remoteAddress !== host) return false

    if (windows) {
      const result = await command(
        cancel,
        adapter,
        "peer",
        String(pid),
        String(socket.remotePort),
        String(socket.localPort),
      )

      return result === "accepted"
    }

    const sockets = await lsof(cancel, pid, "-iTCP", "-sTCP:ESTABLISHED", "-Fn")

    return sockets.includes("n" + host + ":" + socket.remotePort + "->" + host + ":" + socket.localPort)
  })

  return Effect.runPromise(peers.withPermit(check).pipe(Effect.mapError((error) => error.cause)))
}

type Lock = (reason: string, withdraw?: () => Promise<void>, error?: VerificationError) => void

export async function ready(
  info: ReturnType<typeof registration>,
  port: number,
  binary: string,
  adapter: string,
  owner: NonNullable<ReturnType<typeof enrollment>>,
  current: () => boolean,
  password: string,
  log?: (event: "service-warming" | "service-grant") => void,
) {
  function bound() {
    try {
      return !cancel.aborted && current()
    } catch {
      // An unreadable or replaced registration cannot authorize a socket.
      return false
    }
  }

  const lifetime = new AbortController()
  const cancel = lifetime.signal
  let startingUntil = Infinity
  const identity = async () => {
    const pid = String(info.pid)

    if (windows) {
      const started = await command(cancel, adapter, "owner", pid, String(port), binary)

      if (!bound() || !started || info.windowsStarted !== started) throw new VerificationError("owner")

      return started
    }

    const value = adapter
      ? processIdentity(adapter, info.pid)
      : await command(cancel, "/bin/ps", "-p", pid, "-o", "uid=,lstart=,comm=")
    const listeners = await lsof(cancel, info.pid, "-iTCP", "-sTCP:LISTEN", "-Fn")

    if (
      !bound() ||
      !value ||
      (!adapter && Number(value.split(/\s/)[0]) !== process.getuid?.()) ||
      !value.endsWith(" " + binary) ||
      !listeners.includes("n" + host + ":" + port)
    )
      throw new VerificationError("owner")

    const files = await lsof(cancel, info.pid, "-d", "txt,3", "-Ffin")
    if (!files.includes("i" + statSync(binary).ino) || !files.includes("n" + owner.lease))
      throw new VerificationError("lease")
    return adapter ? value.slice(value.indexOf(" ") + 1) : value
  }

  const original = await identity()
  const agent = verifiedAgent(adapter, info.pid, port, bound, cancel)
  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")

  const read = (method: string, url: string, timeout?: number, extra?: Record<string, string>) =>
    new Promise<string | undefined>((resolve, reject) => {
      const healthProbe = url === "/api/info"
      const limit = timeout ?? (healthProbe ? 2_000 : method === "POST" ? 11_000 : 3_000)
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(limit)])
      const headers = { ...extra, authorization, "x-sigma-protocol": "2" }
      request({ host, port, agent, method, headers, path: url, signal }, (response) => {
        if (healthProbe && response.statusCode === 503) {
          response.resume()

          return resolve(undefined)
        }

        if (response.statusCode !== 200 || (!healthProbe && response.headers["cache-control"] !== "no-store")) {
          response.resume()

          return reject(Object.assign(new Error("Managed authority unavailable"), { httpStatus: response.statusCode }))
        }

        const chunks: Buffer[] = []
        let length = 0
        response.on("data", (chunk: Buffer) => {
          length += chunk.length
          if (length > 65536) return response.destroy(new VerificationError("size"))
          chunks.push(chunk)
        })
        response.on("error", reject)
        response.on("end", () => resolve(Buffer.concat(chunks).toString()))
      })
        .on("error", (error) => {
          // A busy startup can accept TCP before it can answer /api/info.
          // Recheck ownership from scratch. Never retry a grant or a denial.
          if (healthProbe && signal.aborted && error.name === "AbortError") {
            log?.("service-warming")

            return resolve(undefined)
          }

          reject(error)
        })
        .end()
    })

  async function authenticate() {
    const body = await read("GET", "/api/info")
    if (body === undefined) return
    const server = health(body)
    if (server.pid !== info.pid || server.version !== info.version) throw new Error("Incompatible managed owner")
    log?.("service-grant")
    const requested = performance.now()
    const initial = Option.getOrUndefined(grant(await read("POST", "/_desktop/grant")))
    if (
      initial?.status === "unavailable" ||
      initial?.status === "denied" ||
      initial?.status === "rejected" ||
      initial?.status === "mismatch"
    )
      throw new DesktopAuthError(initial.status)
    if (initial?.status !== "verified")
      throw new VerificationError("grant-" + (initial?.status ?? "response"), Math.round(performance.now() - requested))
    if (initial.instance !== info.id || initial.scope !== owner.scope) throw new Error("Managed grant mismatch")
    if (!initial.attachment) throw new Error("Incompatible managed service protocol")
    return { attachment: initial.attachment, generation: initial.generation, requested }
  }

  const initial = await authenticate().catch((error) => {
    lifetime.abort()
    agent.destroy()
    throw error
  })
  if (!initial) {
    lifetime.abort()
    agent.destroy()
    return
  }
  const generation = initial.generation
  const attachmentHeaders = { "x-sigma-attachment": initial.attachment, "x-sigma-generation": generation }
  const watchers: FSWatcher[] = []
  let notify: Lock | undefined
  let presence: IncomingMessage | undefined
  let recovery: Promise<boolean> | undefined
  let confirmed = false
  let lastUse = Date.now()

  function close() {
    if (cancel.aborted) return
    lifetime.abort()
    watchers.forEach((watcher) => watcher.close())
    presence?.destroy()
    agent.destroy()
    transport.destroy()
  }

  function lost(check: string, withdraw?: () => Promise<void>) {
    if (cancel.aborted) return
    close()
    notify?.(check, withdraw, new VerificationError(check))
  }

  function binding() {
    if (cancel.aborted) return false
    if (startingUntil !== Infinity && performance.now() >= startingUntil) {
      lost("startup")
      return false
    }
    if (bound()) return true
    lost("binding")
    return false
  }

  function active() {
    return binding() && confirmed && !!presence && !presence.destroyed
  }

  // An admitted request can finish across a recheck. Keep its response
  // paused until the original binding is confirmed, without admitting new work.
  function confirmedReply() {
    return recovery ?? confirmed
  }

  const transport = verifiedAgent(adapter, info.pid, port, binding, cancel, { active, confirmedReply, recover })

  // A single acknowledgement, then silence. Bound only the opening handshake.
  function connectPresence() {
    return new Promise<void>((resolve, reject) => {
      const headers = { authorization, "x-sigma-protocol": "2", ...attachmentHeaders }
      const call = request({ host, port, agent, headers, signal: cancel, path: "/_desktop/presence" }, (response) => {
        response.on("error", reject)
        if (response.statusCode === 503) {
          response.destroy()
          return reject(new Error("Managed service unavailable"))
        }
        if (response.statusCode !== 200 || response.headers["cache-control"] !== "no-store") {
          response.destroy()
          return reject(new VerificationError("presence"))
        }
        response.once("close", () => {
          if (presence !== response) return reject(new Error("Presence disconnected"))
          presence = undefined
          if (!cancel.aborted) void recover()
        })
        let ack = ""
        response.on("data", (chunk: Buffer) => {
          ack += chunk.toString()
          if (!"ready\n".startsWith(ack) || !binding()) {
            response.destroy()
            return reject(new VerificationError("presence"))
          }
          if (ack !== "ready\n") return
          clearTimeout(timer)
          presence = response
          resolve()
        })
      })
      const timer = globalThis.setTimeout(() => call.destroy(new Error("Presence timeout")), 4000)
      call.once("error", reject)
      call.once("close", () => clearTimeout(timer))
      call.end()
    })
  }

  async function verify() {
    if ((await identity()) !== original || !binding()) throw new VerificationError("owner")
    const state = Option.getOrUndefined(grant(await read("GET", "/_desktop/grant")))
    if (state?.status !== "verified") throw new VerificationError("grant-" + (state?.status ?? "response"))
    if (state.scope !== owner.scope || state.generation !== generation || state.instance !== info.id)
      throw new VerificationError("generation")
  }

  // Coalesce attachment rechecks into one bounded local check. Failure
  // to reach the owner keeps forwarding blocked until another operation tries.
  function recover() {
    if (cancel.aborted) return Promise.resolve(false)
    if (recovery) return recovery
    confirmed = false
    recovery = reconcile().finally(() => {
      recovery = undefined
    })
    return recovery
  }

  function failure(error: unknown) {
    if (error instanceof VerificationError) return lost(error.check)
    if (!(error instanceof Error)) return
    if ("httpStatus" in error && [401, 403, 409].includes(Number(error.httpStatus))) return lost("denied")
    // A helper timeout is inconclusive. A completed negative owner check is definitive.
    if ("code" in error && typeof error.code === "number") lost("owner")
  }

  async function reconcile() {
    for (const delay of [0, 150, 600]) {
      try {
        if (delay) await setTimeout(delay, undefined, { signal: cancel })
        if (!binding()) return false
        await verify()
        if (!binding()) return false
        if (!presence || presence.destroyed) await connectPresence()
        if (!binding()) return false
        confirmed = true
        lastUse = Date.now()
        if (active()) return true
      } catch (error) {
        failure(error)
        if (cancel.aborted) return false
      }
    }
    return false
  }

  async function ensure() {
    if (!notify || !binding()) return false
    const now = Date.now()
    // Reconcile on first use after inactivity (including sleep), never on a timer.
    if (!active() || now - lastUse > 30_000 || now < lastUse) return recover()
    lastUse = now
    return true
  }

  return {
    ...info,
    grantRequested: initial.requested,
    async bind(root: string, pid: number, parent: number, image: string, deadline: number) {
      const child = processIdentity(adapter, pid)
      if (!child || !child.startsWith(parent + " ") || !child.endsWith(" " + image))
        throw new VerificationError("child")
      const registration = path.join(root, "state/opencode/service-eric_dev.json")
      const marker = path.join(root, "enrolled-" + owner.id)
      const stamp = (file: string) => lstatSync(file, { bigint: true }).ino.toString()
      const files = [registration, owner.lease, marker]
      const stamps = files.map(stamp)
      await verify()
      const timeout = Math.ceil(deadline - performance.now())
      if (timeout <= 0) throw new VerificationError("startup")
      const result = handoff(
        await read("PUT", "/_desktop/lite", Math.min(3000, timeout), {
          ...attachmentHeaders,
          "x-sigma-handoff": "4",
          "x-sigma-child": String(pid),
          "x-sigma-helper": String(parent),
          "x-sigma-launcher": String(process.pid),
          "x-sigma-image": Buffer.from(child).toString("base64url"),
        }),
      )
      if (result.scope !== owner.scope || result.generation !== generation || result.instance !== info.id)
        throw new VerificationError("generation")
      return {
        current: () =>
          bound() && processIdentity(adapter, pid) === child && files.every((file, i) => stamp(file) === stamps[i]),
        permission: result.permission,
        binding: {
          adapter,
          binary,
          registration,
          lease: owner.lease,
          stamps,
          port,
          pid: info.pid,
          birth: original.split(" ")[0],
          scope: result.scope,
          instance: result.instance,
          generation,
          proof: result.proof,
        },
      }
    },
    binary,
    adapter,
    authorization,
    agent: transport,
    port,
    close,
    current: active,
    confirmedReply,
    ensure,
    recover,
    lost,
    async start(root: string, lock: Lock, deadline = Infinity) {
      if (cancel.aborted) throw new Error("Managed attachment closed")
      notify = lock
      startingUntil = deadline
      // Independent of UI streams, including while reconnecting the control socket.
      for (const directory of [root, path.join(root, "state/opencode")]) {
        const watcher = watch(directory, () => binding())
        watcher.on("error", () => lost("binding"))
        watchers.push(watcher)
      }
      if (!(await recover()) || !active()) throw new Error("Managed attachment unavailable")
      // Only start confirms, after the complete ready line and binding check.
      // Loss can delay idle retirement, but must never invalidate a healthy host.
      const attempt = presence?.headers["x-sigma-attempt"]
      if (typeof attempt === "string") {
        const timeout = 1000
        const receipt = read("POST", "/_desktop/presence", timeout, {
          ...attachmentHeaders,
          "x-sigma-attempt": attempt,
        }).catch(() => undefined)
        // Give a quick quit time to confirm without taking Lite's remaining budget.
        if (deadline - performance.now() > timeout) await receipt
        if (!active()) throw new Error("Managed attachment unavailable")
      }
      startingUntil = Infinity
    },
    scope: owner.scope,
    enrollmentID: owner.id,
    async remote(method: "GET" | "PUT" | "DELETE") {
      if (!(await ensure()) || !active()) throw new Error("Managed attachment unavailable")
      const value = await read(method, "/_desktop/remote", method === "PUT" ? 180_000 : 15_000).catch((error) => {
        failure(error)
        throw error
      })
      if (!(await confirmedReply()) || !active() || (value !== "true" && value !== "false"))
        throw new Error("Invalid remote access response")
      return value === "true"
    },
    withdraw: () => owner.retire(adapter),
    deny: () => owner.deny(adapter),
  }
}

// Authenticate the actual socket before sending credentials, including on reconnect.
function verifiedAgent(
  adapter: string,
  pid: number,
  port: number,
  current: () => boolean,
  cancel: AbortSignal,
  admission?: {
    active: () => boolean
    confirmedReply: () => boolean | Promise<boolean>
    recover: () => Promise<boolean>
  },
) {
  const agent = new Agent({ keepAlive: true })
  Object.assign(agent, {
    createConnection(
      _: Parameters<Agent["createConnection"]>[0],
      done: (error: Error | null, socket?: Socket) => void,
    ) {
      const socket = connect({ port, host, signal: cancel }, async () => {
        // lsof only sees the server end after accept. Never write while waiting.
        const deadline = performance.now() + 500

        try {
          while (!socket.destroyed && current()) {
            if (await peer(adapter, pid, socket, cancel)) {
              if (admission && (!(await admission.confirmedReply()) || !admission.active())) {
                socket.destroy(new Error("Managed attachment unavailable"))
                return
              }
              if (socket.destroyed || !current()) break
              socket.off("error", done)

              return done(null, socket)
            }

            if (performance.now() >= deadline) break
            await setTimeout(25, undefined, { signal: cancel })
          }

          // An unaccepted socket has no peer record yet. Withhold credentials
          // and fail this request. Only a failed owner check can confirm a change.
          if (!socket.destroyed && current()) void admission?.recover()
          socket.destroy(new Error("Managed peer unavailable"))
        } catch (error) {
          if (!socket.destroyed && current()) void admission?.recover()
          socket.destroy(
            error instanceof Error && error.name === "AbortError" ? error : new Error("Unknown managed peer"),
          )
        }
      })

      socket.once("error", done)
    },
  })

  return agent
}

// Each launcher owns a private relay. The main process can use its own
// endpoint. Only Electron's trusted top-level frame gets a per-run header.
export function privateRelay(
  service: NonNullable<Awaited<ReturnType<typeof ready>>>,
  pid: () => number | undefined,
  client: { renderer?: string; lite?: boolean; openapi?: boolean } = {},
) {
  const clients = new WeakMap<Socket, Promise<boolean>>()

  return createServer(async (req, res) => {
    const caller = pid()

    if (!caller) return res.destroy()

    if (!client.renderer || req.headers.authorization !== client.renderer) {
      const check = clients.get(req.socket) ?? peer(service.adapter, caller, req.socket).catch(() => false)
      clients.set(req.socket, check)

      if (!(await check) || res.destroyed) return res.destroy()
    }
    if (!(await service.ensure()) || res.destroyed || !service.current()) return res.destroy()

    // Lite has no local CLI. Only the verified Rune peer can change its supervisor's tunnel.
    if (client.lite && req.url === "/_desktop/remote") {
      const method = req.method
      if (method !== "GET" && method !== "PUT" && method !== "DELETE") return res.writeHead(405).end()
      const enabled = await service.remote(method).catch(() => undefined)
      if (!service.current() || res.destroyed) return res.destroy()
      if (enabled === undefined) return res.writeHead(503).end()
      return res
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(String(enabled))
    }

    const discovery = client.openapi && req.method === "GET" && req.url === "/openapi.json"
    if (!req.url?.startsWith("/api/") && !discovery) return res.writeHead(404).end()

    const headers: typeof req.headers = {
      ...req.headers,
      host: host + ":" + service.port,
      authorization: service.authorization,
    }

    if (client.lite) headers["x-sigma-lite"] = "1"

    const call = request(
      { host, port: service.port, method: req.method, path: req.url, agent: service.agent, headers },
      async (response) => {
        // Install before any await. A truncated stream wakes just its subscriber.
        response.once("error", () => res.destroy())
        if (response.statusCode === 401) {
          service.lost("denied", service.deny)
          response.destroy()
          return res.destroy()
        }

        // A 403 needs fresh proof, even on a healthy connection. Other
        // responses only join an existing check. IncomingMessage stays paused.
        const allowed = response.statusCode === 403 ? await service.recover() : await service.confirmedReply()
        if (!allowed || res.destroyed || !service.current()) {
          response.destroy()
          return res.destroy()
        }
        res.writeHead(response.statusCode ?? 502, response.headers)
        response.pipe(res)
      },
    )

    call.on("error", () => {
      // Fail only the ambiguous request. Recovery never replays its body.
      res.destroy()
    })
    res.on("close", () => {
      if (!res.writableFinished) call.destroy()
    })
    req.pipe(call)
  })
}

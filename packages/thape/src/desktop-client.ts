import { execFile } from "node:child_process"
import { lstatSync, readFileSync, statSync } from "node:fs"
import { Agent, createServer, request, type ServerResponse } from "node:http"
import { connect, type Socket } from "node:net"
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
    readonly elapsedMs: number,
    readonly remainingAtStartMs?: number,
    readonly ownerMs?: number,
    cause?: unknown,
  ) {
    super("Managed authority changed", { cause })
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
        expires: Schema.Int,
      }),
      Schema.Struct({
        status: Schema.Literals(["denied", "rejected", "expired", "unavailable", "mismatch", "missing"]),
      }),
    ]),
  ),
)

const exec = promisify(execFile)

async function command(file: string, ...args: string[]) {
  // An explicit abort distinguishes a helper timeout from a failed identity check.
  const result = await exec(file, args, { signal: AbortSignal.timeout(750), windowsHide: true })

  return result.stdout.trim()
}

async function lsof(pid: number, ...args: string[]) {
  const result = await command("/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), ...args)

  return result.split("\n")
}

// Rune opens many sockets at once during restore. Bound the helper processes
// without queuing the heartbeat's owner check behind the entire burst.
const peers = Semaphore.makeUnsafe(4)

function peer(adapter: string, pid: number, socket: Socket) {
  const check = Effect.tryPromise(async () => {
    if (socket.destroyed) return false

    if (windows) {
      const result = await command(adapter, "peer", String(pid), String(socket.remotePort), String(socket.localPort))

      return result === "accepted"
    }

    const sockets = await lsof(pid, "-iTCP", "-sTCP:ESTABLISHED", "-Fn")

    return sockets.includes("n" + host + ":" + socket.remotePort + "->" + host + ":" + socket.localPort)
  })

  return Effect.runPromise(peers.withPermit(check).pipe(Effect.mapError((error) => error.cause)))
}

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
  const identity = async () => {
    const pid = String(info.pid)

    if (windows) {
      const started = await command(adapter, "owner", pid, String(port), binary)

      if (!current() || !started || info.windowsStarted !== started) throw new Error("Managed owner changed")

      return started
    }

    const value = await command("/bin/ps", "-p", pid, "-o", "uid=,lstart=,comm=")
    const listeners = await lsof(info.pid, "-iTCP", "-sTCP:LISTEN", "-Fn")

    if (
      !current() ||
      Number(value.split(/\s/)[0]) !== process.getuid?.() ||
      !value.endsWith(" " + binary) ||
      !listeners.includes("n" + host + ":" + port)
    )
      throw new Error("Managed owner changed")

    return value
  }

  const original = await identity()

  if (!windows) {
    const files = await lsof(info.pid, "-d", "txt,3", "-Ffin")

    if (!files.includes("i" + statSync(binary).ino) || !files.includes("n" + owner.lease))
      throw new Error("Wrong service image or lease")
  }

  // Keep the verified grant socket available even when a relay opens long-lived streams.
  const agent = verifiedAgent(adapter, info.pid, port, current)
  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")

  const read = (method: string, url: string, presence = "0", timeout?: number) =>
    new Promise<string | undefined>((resolve, reject) => {
      const healthProbe = url === "/api/info"
      const signal = AbortSignal.timeout(timeout ?? (healthProbe ? 2_000 : method === "POST" ? 11_000 : 900))
      const headers = { authorization, "x-sigma-presence": presence }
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
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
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

  const body = await read("GET", "/api/info")

  if (body === undefined) {
    agent.destroy()

    return
  }

  const server = health(body)

  if (server.pid !== info.pid || server.version !== info.version) throw new Error("Incompatible managed owner")
  log?.("service-grant")
  const requested = Date.now()
  const initial = Option.getOrUndefined(grant(await read("POST", "/_desktop/grant")))

  if (
    initial?.status === "unavailable" ||
    initial?.status === "denied" ||
    initial?.status === "rejected" ||
    initial?.status === "mismatch"
  )
    throw new DesktopAuthError(initial.status)

  if (initial?.status !== "verified")
    throw new VerificationError("grant-" + (initial?.status ?? "response"), Date.now() - requested)

  if (initial.instance !== info.id || initial.scope !== owner.scope) throw new Error("Managed grant mismatch")

  const generation = initial.generation
  let until = 0
  let expires = initial.expires

  // Rune polls every 25 ms and macOS can take several frames to hide a window.
  const timing = () => ({ deadline: until - 125, expires })

  async function verify(starting = false, extend = true) {
    const start = Date.now()
    const previous = until
    let ownerStart: number | undefined

    function failure(check: string, cause?: unknown) {
      const now = Date.now()

      return new VerificationError(
        check,
        now - start,
        previous ? previous - start : undefined,
        ownerStart === undefined ? undefined : now - ownerStart,
        cause,
      )
    }

    const body = await read("GET", "/_desktop/grant", starting ? "starting" : extend ? "1" : "0").catch((error) => {
      throw failure("grant-request", error)
    })

    const state = Option.getOrUndefined(grant(body))

    if (state?.status !== "verified") throw failure("grant-" + (state?.status ?? "response"))

    const next = Math.min(start + 1500, state.expires)

    if (state.scope !== owner.scope) throw failure("scope")

    if (state.generation !== generation) throw failure("generation")

    if (state.instance !== info.id) throw failure("instance")

    if (state.expires > start + 46000) throw failure("expiry-range")

    ownerStart = Date.now()

    try {
      if ((await identity()) !== original) throw new Error("Managed owner changed")
    } catch (error) {
      throw failure("owner", error)
    }

    if (Date.now() >= next) throw failure(state.expires <= start + 1500 ? "grant-expired" : "verification-timeout")

    if (!starting && Date.now() >= until) throw failure("heartbeat-late")

    if (extend) {
      until = next
      expires = state.expires
    }

    return timing().deadline
  }

  await verify(true)

  function invalid() {
    const start = Date.now()

    if (start >= until) return new VerificationError("relay-deadline", 0, until - start)

    if (!current()) return new VerificationError("relay-binding", Date.now() - start, until - start)
  }

  const active = () => !invalid()

  const transport = verifiedAgent(adapter, info.pid, port, active)
  return {
    ...info,
    binary,
    adapter,
    authorization,
    agent: transport,
    close() {
      agent.destroy()
      transport.destroy()
    },
    port,
    verify,
    timing,
    suspend() {
      // Invalidate in-flight heartbeats and cut off streams. Keep the separate
      // grant socket so the same verified service can be checked again.
      until = 0
      transport.destroy()
    },
    scope: owner.scope,
    enrollmentID: owner.id,
    async remote(method: "GET" | "PUT" | "DELETE") {
      const value = await read(method, "/_desktop/remote", "0", method === "PUT" ? 180_000 : 15_000)
      if (!active() || (value !== "true" && value !== "false")) throw new Error("Invalid remote access response")
      return value === "true"
    },
    current: active,
    invalid,
    withdraw: () => owner.retire(adapter),
    deny: () => owner.deny(adapter),
  }
}

// Authenticate the actual socket before sending credentials, including on reconnect.
function verifiedAgent(adapter: string, pid: number, port: number, current: () => boolean) {
  const agent = new Agent({ keepAlive: true })
  Object.assign(agent, {
    createConnection(
      _: Parameters<Agent["createConnection"]>[0],
      done: (error: Error | null, socket?: Socket) => void,
    ) {
      const socket = connect(port, host, async () => {
        // lsof only sees the server end after accept. Never write while waiting.
        const deadline = Date.now() + 500

        try {
          while (!socket.destroyed && current()) {
            if (await peer(adapter, pid, socket)) {
              if (socket.destroyed || !current()) break
              socket.off("error", done)

              return done(null, socket)
            }

            if (Date.now() >= deadline) break
            await setTimeout(25)
          }

          socket.destroy(new Error("Managed peer changed"))
        } catch (error) {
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
  lock: (reason: string, withdraw?: () => Promise<void>, error?: VerificationError) => void,
  client: { renderer?: string; lite?: boolean; openapi?: boolean } = {},
) {
  const clients = new WeakMap<Socket, Promise<boolean>>()

  function valid(res: ServerResponse) {
    const error = service.invalid()

    if (!error) return true
    lock("expired", undefined, error)
    res.destroy()

    return false
  }

  return createServer(async (req, res) => {
    if (!valid(res)) return
    const caller = pid()

    if (!caller) return res.destroy()

    if (!client.renderer || req.headers.authorization !== client.renderer) {
      const check = clients.get(req.socket) ?? peer(service.adapter, caller, req.socket).catch(() => false)
      clients.set(req.socket, check)

      if (!(await check) || res.destroyed) return res.destroy()

      if (!valid(res)) return
    }

    // Lite has no local CLI. Only the verified Rune peer can change its supervisor's tunnel.
    if (client.lite && req.url === "/_desktop/remote") {
      const method = req.method
      if (method !== "GET" && method !== "PUT" && method !== "DELETE") return res.writeHead(405).end()
      const enabled = await service.remote(method).catch(() => undefined)
      if (!valid(res) || res.destroyed) return res.destroy()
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

    const started = Date.now()
    const call = request(
      { host, port: service.port, method: req.method, path: req.url, agent: service.agent, headers },
      async (response) => {
        if (response.statusCode === 401) return lock("denied", service.deny)
        if (!valid(res)) return response.destroy()

        // A permission denial is local to the action if the original
        // grant is still live. Never extend presence on this check.
        if (response.statusCode === 403) {
          try {
            await service.verify(false, false)
          } catch (error) {
            lock("denied", undefined, error instanceof VerificationError ? error : undefined)
            response.destroy()
            return res.destroy()
          }
        }

        if (res.destroyed) return response.destroy()
        res.writeHead(response.statusCode ?? 502, response.headers)
        // A truncated event stream must wake its subscriber so it can reconnect.
        response.on("error", () => res.destroy())
        response.pipe(res)
      },
    )

    call.on("error", (error) => {
      if (res.destroyed || !valid(res)) return
      // A recovering desktop keeps its windows. Fail this request without
      // replaying it, even if the next heartbeat confirms the same service.
      res.destroy()
      lock(
        "disconnected",
        undefined,
        new VerificationError("relay-request", Date.now() - started, undefined, undefined, error),
      )
    })
    res.on("close", () => {
      if (!res.writableFinished) call.destroy()
    })
    req.pipe(call)
  })
}

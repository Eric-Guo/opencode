import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { Agent, createServer, request } from "node:http"
import { connect, type Socket } from "node:net"
import { homedir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { desktopStartupBundle } from "@opencode/app/i18n/desktop-native"
import {
  CredentialStoreError,
  credential,
  enrollment,
  instancePassword,
  logoutEnrollment,
} from "@opencode/thape/managed"
import { DesktopAuthError, desktopEmployee } from "@opencode/thape/sso"
import { Effect, Option, Schema, Semaphore } from "effect"
import { spawnServiceContender } from "../../../../client/src/service-contender"
import { ownerAlive } from "../../../../client/src/service-provenance"
import { signInLog, writeDiagnostic } from "../lifecycle/sign-in-log"
import { sigmaService } from "../../shared/sigma.mjs"
import { managedRuntime, type Runtime } from "./managed-runtime"

export { WithdrawalError } from "@opencode/thape/managed"

class VerificationError extends Error {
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

const diagnosticCodes = new Set([
  "ABORT_ERR",
  "EACCES",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOENT",
  "EPERM",
  "EPIPE",
  "ETIMEDOUT",
])

const diagnosticError = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.optional(Schema.String), httpStatus: Schema.optional(Schema.Number) }),
)

// Only record known diagnostics. Exceptions can contain command arguments or grant payloads.
export function liteLog(root: string, event: string, phase: string, cause?: unknown) {
  const failure = cause instanceof VerificationError ? cause : undefined
  const error = failure ? failure.cause : cause
  const details = error instanceof Error ? Option.getOrUndefined(diagnosticError(error)) : undefined
  writeDiagnostic(root, "lite.log", {
    pid: process.pid,
    event,
    phase,
    check: failure?.check,
    elapsedMs: failure?.elapsedMs,
    remainingAtStartMs: failure?.remainingAtStartMs,
    ownerMs: failure?.ownerMs,
    status: details?.httpStatus,
    code: details?.code && diagnosticCodes.has(details.code) ? details.code : undefined,
    location: error instanceof Error ? error.stack?.match(/(?:sigma-lite|managed)\.mjs:\d+:\d+/)?.[0] : undefined,
  })
}

export class LegacyServiceActiveError extends Error {}

export function authenticationMessage(error?: Error) {
  if (error instanceof DesktopAuthError) return `desktop.auth.${error.reason}` as const

  if (error instanceof CredentialStoreError) return "desktop.auth.storage"

  if (error instanceof LegacyServiceActiveError) return "desktop.startup.legacy"

  return "desktop.startup.failed"
}

export function liteRecovery(error: Error) {
  return desktopStartupBundle([Intl.DateTimeFormat().resolvedOptions().locale]).messages[authenticationMessage(error)]
}

const windows = process.platform === "win32"

const host = "127.0.0.1"

const uuid = Schema.String.check(Schema.isUUID())

const binary = Schema.Struct({ path: Schema.String, sha256: Schema.String })

const receipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.NonEmptyString,
      runtime: Schema.optional(binary),
      target: Schema.optional(Schema.String),
      appID: Schema.optional(Schema.String),
      service: binary,
      adapter: binary,
    }),
  ),
)

const processFields = {
  url: Schema.String,
  windowsStarted: Schema.optional(Schema.String),
  pid: Schema.Int.check(Schema.isGreaterThan(1)),
}

const previousRegistration = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct(processFields)))

const registration = Schema.decodeUnknownSync(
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

export function staged(directory: string) {
  const manifest = receipt(readFileSync(path.join(directory, "lite-build.json"), "utf8"))

  if (
    manifest.runtime &&
    (manifest.appID !== "ai.opencode.desktop" ||
      manifest.target !== process.platform + "-" + process.arch ||
      !/^0\.0\.0-dev-\d+(?:\.\d+)?$/.test(manifest.version))
  )
    throw new Error("Incompatible managed desktop build")

  const build = {
    packaged: !!manifest.runtime,
    version: manifest.version,
    adapter: { ...manifest.adapter, path: path.resolve(directory, manifest.adapter.path) },
    service: { ...manifest.service, path: path.resolve(directory, manifest.service.path) },
  }

  if (
    build.adapter.path !== path.join(directory, windows ? "sigma-windows.exe" : "sigma-mac") ||
    build.service.path !== path.join(directory, "..", build.packaged ? sigmaService(windows) : "opencode-cli")
  )
    throw new Error("Invalid managed stage")

  for (const file of [build.adapter, build.service]) {
    if (
      realpathSync(file.path) !== file.path ||
      createHash("sha256").update(readFileSync(file.path)).digest("hex") !== file.sha256
    )
      throw new Error("Managed build changed")
  }

  return build
}

const exec = promisify(execFile)

async function command(file: string, ...args: string[]) {
  const result = await exec(file, args, { timeout: 750, windowsHide: true })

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

  return Effect.runPromise(peers.withPermit(check))
}

export function windowsEnvironment(root: string, home = root) {
  const system = process.env.SystemRoot

  if (!system) throw new Error("Windows system directory unavailable")

  return {
    SystemRoot: system,
    PATH: path.join(system, "System32"),
    USERPROFILE: home,
    APPDATA: path.join(root, "config"),
    LOCALAPPDATA: path.join(root, "data"),
    TEMP: path.join(root, "cache"),
    TMP: path.join(root, "cache"),
  }
}

export function logout(root: string, directory: string) {
  const build = staged(directory)
  logoutEnrollment(root, build.adapter.path, undefined, build.packaged)
}

export async function checkPreviousService(root: string, home: string) {
  // Previous CLI releases do not participate in the shared database lock.
  // Check on attach, not just at enrollment, including a Lite-first launch.
  const previous = path.join(home, ".local/state/opencode/service-eric_dev.json")

  if (existsSync(previous)) {
    const info = previousRegistration(readFileSync(previous, "utf8"))

    if ((await ownerAlive(info)) !== false) {
      signInLog(root, "legacy-service-active")
      throw new LegacyServiceActiveError("Stop the previous desktop service before upgrading")
    }
  }
}

export async function attach(
  root: string,
  directory: string,
  fetchEmployee: Parameters<typeof desktopEmployee>[1] = fetch,
) {
  const build = staged(directory)

  if (build.packaged && existsSync(path.join(root, "../.thape-sso-bearer-api-key")))
    throw new Error("Verify the previous desktop account in Electron")
  const home = build.packaged ? homedir() : root
  const owner = enrollment(root, build.adapter.path, home)

  if (!owner) throw new DesktopAuthError("rejected")
  const token = credential(build.adapter.path, "read", owner.id)

  const employee = await desktopEmployee(token, fetchEmployee).catch((error) => {
    if (error instanceof DesktopAuthError && error.reason !== "unavailable") owner.retire(build.adapter.path)
    throw error
  })

  if (employee.subject !== owner.subject) {
    owner.retire(build.adapter.path)
    throw new DesktopAuthError("mismatch")
  }

  if (build.packaged) {
    await checkPreviousService(root, home)
    const database = lstatSync(owner.database, { throwIfNoEntry: false })

    if (database && (!database.isFile() || database.nlink > 1)) throw new Error("Invalid desktop database")
    signInLog(root, "shared-history")
  }

  const file = path.join(root, "state/opencode/service-eric_dev.json")

  const config = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ port: Schema.Int })))(
    readFileSync(path.join(root, "config/opencode/service-eric_dev.json"), "utf8"),
  )

  const snapshot = () => {
    const stat = lstatSync(file)

    if (!stat.isFile() || (!windows && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
      throw new Error("Invalid registration")

    return readFileSync(file, "utf8")
  }

  mkdirSync(path.join(root, "cache"), { recursive: true, mode: 0o700 })
  // Cold startup includes copying and verifying the service, starting Node
  // and opening the existing history. Never extend an active grant for this.
  const start = Date.now()

  const contender = (runtime: Runtime) => {
    mkdirSync(path.dirname(owner.lease), { recursive: true, mode: 0o700 })

    return spawnServiceContender(runtime.adapter, ["serve", owner.lease, runtime.binary], {
      ...Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined])),
      // location.get defaults to the service home. Keep 7777's existing
      // project path independent of which client wins election.
      HOME: home,
      ...(windows ? windowsEnvironment(root, home) : { SHELL: "/bin/sh", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }),
      TMPDIR: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_DATA_HOME: path.join(root, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      OPENCODE_CONFIG_DEFAULTS_DIR: path.join(directory, "../thape-config"),
      OPENCODE_CLIENT: "desktop",
      OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      SIGMA_LITE_ROOT: root,
      SIGMA_LITE_ENROLLMENT: owner.id,
    })
  }

  const attempts: ReturnType<typeof contender>[] = []
  const retire = new Set<string>()
  let runtime: Runtime | undefined

  try {
    while (Date.now() - start < 60_000 && owner.current()) {
      const original = existsSync(file) ? snapshot() : undefined
      const info = original && registration(original)
      const attempt = attempts.at(-1)

      if (attempt?.error() || (attempt?.exited() && (attempt.child.exitCode || attempt.child.signalCode))) {
        signInLog(root, "service-exited")
        throw new Error("Managed startup failed")
      }

      if (info && (await ownerAlive(info)) !== false) {
        if (info.url !== "http://" + host + ":" + config.port) throw new Error("Incompatible managed service")

        if (info.version !== build.version) {
          if (!build.packaged) throw new Error("Incompatible managed service")

          if (Date.now() - start >= 20_000) break
          // Ask this instance to retire only when the usual peer, job and
          // execution checks allow it. Never authenticate to an older image.
          const marker = path.join(root, "retire-" + info.id)

          if (!retire.has(marker)) {
            writeFileSync(marker, "", { mode: 0o600 })
            retire.add(marker)
          }

          await setTimeout(250)
          continue
        }

        if (!runtime) signInLog(root, "service-found")
        runtime ??= await managedRuntime(root, build, false)
        const binding = () => owner.current() && snapshot() === original

        const connection = await ready(
          root,
          info,
          config.port,
          runtime.binary,
          build.adapter.path,
          owner,
          binding,
          instancePassword(token, info.id),
        )

        if (connection) return { ...connection, user: employee.user, home }
      } else if (!attempt || (attempt.exited() && attempts.length < 2)) {
        if (!runtime) signInLog(root, "service-staging")
        runtime ??= await managedRuntime(root, build, true)

        if (owner.current()) {
          signInLog(root, "service-starting")
          attempts.push(contender(runtime))
        }
      }

      await setTimeout(attempt?.exited() ? 500 : 100)
    }

    if (!owner.current()) throw new Error("Enrollment withdrawn")
    signInLog(root, "service-timeout")
    throw new Error("Managed startup timed out")
  } finally {
    attempts.forEach((attempt) => attempt.release())
    retire.forEach((marker) => rmSync(marker, { force: true }))
  }
}

async function ready(
  root: string,
  info: ReturnType<typeof registration>,
  port: number,
  binary: string,
  adapter: string,
  owner: NonNullable<ReturnType<typeof enrollment>>,
  current: () => boolean,
  password: string,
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

  const read = (method: string, url: string, presence = "0") =>
    new Promise<string | undefined>((resolve, reject) => {
      const healthProbe = url === "/api/info"
      const signal = AbortSignal.timeout(healthProbe ? 2_000 : method === "POST" ? 11_000 : 900)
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
            signInLog(root, "service-warming")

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
  signInLog(root, "service-grant")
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

    if (extend) until = next

    // Start closing before the grant deadline. Rune polls every 25 ms and
    // macOS can keep a destroyed window visible for several more frames.
    return until - 125
  }

  await verify(true)

  function invalid() {
    const start = Date.now()

    if (start >= until) return new VerificationError("relay-deadline", 0, until - start)

    if (!current()) return new VerificationError("relay-binding", Date.now() - start, until - start)
  }

  const active = () => !invalid()

  return {
    ...info,
    binary,
    adapter,
    authorization,
    agent: verifiedAgent(adapter, info.pid, port, active),
    port,
    verify,
    scope: owner.scope,
    enrollmentID: owner.id,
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
        } catch {
          socket.destroy(new Error("Unknown managed peer"))
        }
      })

      socket.once("error", done)
    },
  })

  return agent
}

// Each launcher owns a private relay. The main process can use its own
// endpoint. Only Electron's trusted top-level frame gets a per-run header.
export function relay(
  service: Awaited<ReturnType<typeof attach>>,
  pid: () => number | undefined,
  lock: (reason: string, withdraw?: () => Promise<void>, error?: VerificationError) => void,
  renderer?: string,
) {
  const clients = new WeakMap<Socket, Promise<boolean>>()

  function valid() {
    const error = service.invalid()

    if (!error) return true
    lock("expired", undefined, error)

    return false
  }

  return createServer(async (req, res) => {
    if (!valid()) return
    const client = pid()

    if (!client) return res.destroy()

    if (!renderer || req.headers.authorization !== renderer) {
      const check = clients.get(req.socket) ?? peer(service.adapter, client, req.socket).catch(() => false)
      clients.set(req.socket, check)

      if (!(await check) || res.destroyed) return res.destroy()

      if (!valid()) return
    }

    if (!req.url?.startsWith("/api/")) return res.writeHead(404).end()

    const headers: typeof req.headers = {
      ...req.headers,
      host: host + ":" + service.port,
      authorization: service.authorization,
    }

    if (!renderer) headers["x-sigma-lite"] = "1"

    const call = request(
      { host, port: service.port, method: req.method, path: req.url, agent: service.agent, headers },
      async (response) => {
        if (!valid()) return

        if (response.statusCode === 401) return lock("denied", service.deny)

        // A permission denial is local to the action if the original
        // grant is still live. Never extend presence on this check.
        if (response.statusCode === 403) {
          try {
            await service.verify(false, false)
          } catch {
            return lock("denied")
          }
        }

        if (res.destroyed) return response.destroy()
        res.writeHead(response.statusCode ?? 502, response.headers)
        // A truncated event stream must wake its subscriber so it can reconnect.
        response.on("error", () => res.destroy())
        response.pipe(res)
      },
    )

    call.on("error", () => {
      if (!res.destroyed) lock("disconnected")
    })
    res.on("close", () => {
      if (!res.writableFinished) call.destroy()
    })
    req.pipe(call)
  })
}

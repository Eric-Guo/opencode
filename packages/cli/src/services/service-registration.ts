export * as ServiceRegistration from "./service-registration"

import { Service, type Info } from "@opencode/client/effect/service"
import { ProcessOwner } from "@opencode/util/process-owner"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Duration, Effect, FileSystem, Schedule, Schema } from "effect"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { OPENCODE_VERSION } from "../version"

const infoJson = Schema.fromJsonString(Service.Info)
const encodeInfo = Schema.encodeEffect(infoJson)
const decodeInfo = Schema.decodeUnknownEffect(infoJson)

export const register = Effect.fnUntraced(function* (options: {
  readonly address: NetAddress.SocketAddress
  readonly password?: string
  readonly id: string
  readonly file: string
  readonly shutdown: Effect.Effect<void>
  readonly onRecheck?: () => void
  readonly checkInterval?: Duration.Input
}) {
  const fs = yield* FileSystem.FileSystem
  const temp = options.file + "." + options.id + ".tmp"
  yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
  const directory = yield* fs.realPath(path.dirname(options.file))
  yield* ProcessOwner.lease(
    path.join(directory, path.basename(options.file) + ".owner"),
    "Another managed service owns this registration",
  )
  const windowsStarted = yield* Service.windowsStarted
  const previous = yield* fs.readFileString(options.file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(undefined),
    ),
  )
  if (previous !== undefined) {
    const owner = yield* decodeInfo(previous)
    // This Windows contender is already listening. A legacy record with our recycled PID
    // could otherwise mistake our own health response for the previous server's.
    const reusedOwnPid =
      process.platform === "win32" &&
      owner.pid === process.pid &&
      owner.provenance === undefined &&
      owner.windowsStarted === undefined

    if (!reusedOwnPid && (yield* Service.ownerAlive(owner)) !== false)
      return yield* Effect.fail(new Error("A live service still owns this registration"))
  }
  const info = {
    id: options.id,
    version: OPENCODE_VERSION,
    url: NetAddress.isInetAddress(options.address)
      ? localURL(NetAddress.formatIp(options.address.address), options.address.port)
      : HttpServer.formatAddress(options.address),
    pid: process.pid,
    password: options.password,
    provenance: yield* Service.provenance,
    windowsStarted,
  }
  const encoded = yield* encodeInfo(info)
  // A managed registration is also the logout notification channel. If it
  // becomes read-only, retire this owner without withdrawing the enrollment.
  const current: Effect.Effect<string, unknown> = options.onRecheck
    ? Effect.tryPromise(() => readFile(options.file, { encoding: "utf8", flag: "r+" }))
    : fs.readFileString(options.file)
  const owns = (found: Info) =>
    found.id === info.id &&
    found.version === info.version &&
    found.url === info.url &&
    found.pid === info.pid &&
    found.password === info.password &&
    found.windowsStarted === info.windowsStarted &&
    JSON.stringify(found.provenance) === JSON.stringify(info.provenance)
  yield* fs
    .writeFileString(temp, encoded, { mode: 0o600 })
    .pipe(
      // Windows rename can fail with EPERM while a contender or test polls the registration file.
      Effect.andThen(
        fs.rename(temp, options.file).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("10 millis") })),
      ),
    )
  // Reuse the ownership check's bytes. A logout can touch the registration
  // without changing its JSON value. A missed cycle may also mean system sleep.
  const interval = options.checkInterval ?? "5 seconds"
  const gap = 2 * Duration.toMillis(interval)
  let previousText = encoded
  let last = Date.now()
  yield* current.pipe(
    Effect.flatMap((text) =>
      decodeInfo(text).pipe(
        Effect.tap((found) => {
          if (!options.onRecheck || !owns(found)) return Effect.void
          const now = Date.now()
          if (text !== previousText || now < last || now - last > gap) options.onRecheck()
          previousText = text
          last = now
          return Effect.void
        }),
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("managed service registration check failed; shutting down", {
        cause,
        serviceID: options.id,
        servicePID: process.pid,
        registration: options.file,
      }).pipe(Effect.andThen(Effect.failCause(cause))),
    ),
    Effect.tap((found) =>
      owns(found)
        ? Effect.void
        : Effect.logWarning("managed service registration replaced; shutting down", {
            serviceID: options.id,
            servicePID: process.pid,
            registration: options.file,
            observedServiceID: found.id,
            observedServicePID: found.pid,
            observedVersion: found.version,
            observedURL: found.url,
          }),
    ),
    Effect.filterOrFail(owns),
    Effect.repeat(Schedule.spaced(interval)),
    Effect.ignore,
    Effect.andThen(options.shutdown),
    Effect.forkScoped,
  )
  return fs.readFileString(options.file).pipe(
    Effect.flatMap(decodeInfo),
    Effect.flatMap((found) => (owns(found) ? fs.remove(options.file) : Effect.void)),
    Effect.ignore,
  )
})

/** Local discovery must connect to loopback, not a wildcard bind address that may go through a proxy. */
export function localURL(host: string, port: number) {
  const hostname =
    host === "0.0.0.0"
      ? "127.0.0.1"
      : host === "::" || host === "[::]"
        ? "::1"
        : host
  return `http://${hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname}:${port}`
}

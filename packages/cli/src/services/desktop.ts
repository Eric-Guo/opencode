import { Service } from "@opencode/client/effect/service"
import { privateRelay, ready, registration, snapshot } from "@opencode/thape/desktop-client"
import { credential, enrollment, instancePassword, serviceConfig } from "@opencode/thape/managed"
import { desktopEmployee } from "@opencode/thape/sso"
import { Global } from "@opencode/util/global"
import { Effect, Schedule } from "effect"
import { existsSync, lstatSync, realpathSync } from "node:fs"
import path from "node:path"
import pkg from "../../package.json" with { type: "json" }
import { databasePath } from "../database-path"
import { OPENCODE_VERSION } from "../version"

// Desktop owns election, upgrade and shutdown. Attach only to a live owner
// of the same history, without publishing it as a CLI-managed service.
export const attach = Effect.fn("cli.desktop.attach")(function* () {
  const global = yield* Global.Service
  const windows = process.platform === "win32"
  const appData = windows ? process.env.APPDATA : path.join(global.home, "Library/Application Support")
  if (!appData || databasePath(global.data) !== path.join(global.home, ".local/share/opencode/opencode-eric_dev.db"))
    return
  const base = path.join(appData, "ai.opencode.desktop")
  const account = existsSync(path.join(base, "accounts")) ? path.join(base, "accounts/active") : base
  const root = path.join(account, "managed")
  const file = path.join(root, "state/opencode/service-eric_dev.json")
  const original = snapshot(file)
  if (original === undefined) return
  const info = registration(original)
  if ((yield* Service.ownerAlive(info)) === false) return
  const port = serviceConfig(root).port
  if (info.url !== "http://127.0.0.1:" + port) return yield* Effect.fail(new Error("Unexpected SigmaAgents endpoint"))
  if (info.version !== OPENCODE_VERSION)
    return yield* Effect.fail(new Error("SigmaAgents Desktop and this CLI must use the same build to share history"))

  const cli = path.join(account, "cli")
  const binary = path.join(cli, "sigmaagents-v" + pkg.version + (windows ? "-x64.exe" : "-arm64"))
  const adapter = path.join(cli, "sigma-lite", windows ? "sigma-windows.exe" : "sigma-mac")
  for (const image of [binary, adapter]) {
    const stat = lstatSync(image)
    if (
      !stat.isFile() ||
      realpathSync.native(image) !== image ||
      (!windows && (stat.uid !== process.getuid?.() || stat.mode & 0o022))
    )
      throw new Error("Invalid SigmaAgents runtime")
  }
  const owner = enrollment(root, adapter, global.home)
  if (!owner) return yield* Effect.fail(new Error("Sign in to SigmaAgents Desktop before attaching"))
  const current = () => owner.current() && snapshot(file) === original
  const service = yield* Effect.tryPromise(async () => {
    const token = credential(adapter, "read", owner.id)
    const employee = await desktopEmployee(token, fetch)
    if (employee.subject !== owner.subject || !current()) throw new Error("SigmaAgents account changed")
    const active = await ready(info, port, binary, adapter, owner, current, instancePassword(token, info.id))
    if (!active) throw new Error("SigmaAgents Desktop is still starting")
    return active
  })

  // The private relay checks the calling PID and authenticates every upstream socket.
  const server = privateRelay(service, () => process.pid, close, { openapi: true })
  function close() {
    server.close()
    server.closeAllConnections()
    service.close()
  }
  yield* Effect.addFinalizer(() => Effect.sync(close))
  yield* Effect.tryPromise(
    () => new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve)),
  )
  const address = server.address()
  if (!address || typeof address === "string") return yield* Effect.fail(new Error("Missing SigmaAgents endpoint"))
  yield* Effect.tryPromise(() => service.verify()).pipe(
    Effect.repeat(Schedule.spaced("250 millis")),
    Effect.catch(() => Effect.sync(close)),
    Effect.forkScoped,
  )
  const remote = (method: "GET" | "PUT" | "DELETE") => Effect.tryPromise(() => service.remote(method))
  return { url: "http://127.0.0.1:" + address.port, desktopURL: info.url, remote }
})

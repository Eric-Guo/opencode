import { app } from "electron"
import { SidecarChanged } from "../../shared/ipc-rpc/events"
import { emitIpcEvent } from "../ipc-events"
import { ApplicationLifecycle } from "../lifecycle"
import { endsApp } from "../lifecycle/machine"
import { Shutdown } from "../lifecycle/shutdown"
import { getPrimaryWebContents, getRendererWindows } from "../windows"
import { Context, Effect, FileSystem, Layer, Path, Predicate } from "effect"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import extension from "#desktop-main-extension"
import { CHANNEL } from "../constants"
import { BackgroundServiceMachine } from "./background-service-machine"
import { cleanStages } from "./cli-stages"
import { cliChannel, serviceFile } from "./cli-version"
import { DesktopCli } from "./desktop-cli"
import { getKeepServiceRunning } from "./keep-running"
import { ServiceOptions } from "./service-options"
import { randomUUID } from "node:crypto"
import { SidecarCredentials } from "./sidecar-credentials"
import { DesktopProxy } from "../network"
import { ensureProxyService } from "./proxy"

export * as BackgroundService from "./background-service"

export interface Interface {
  readonly connection: Effect.Effect<SidecarCredentials.Data>
  readonly reconnect: Effect.Effect<SidecarCredentials.Data>
  readonly stop: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("opencode/desktop/BackgroundService") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    if (process.env.SIGMA_LITE_ROOT !== undefined) {
      const { lockManaged, managedConnection } = yield* Effect.promise(() => import("../lifecycle/employee"))
      const active = managedConnection()
      const { relay } = yield* Effect.promise(() => import("./managed"))
      const renderer = "Bearer " + randomUUID()

      const server = relay(active, () => process.pid, lockManaged, renderer)

      yield* Effect.acquireRelease(
        Effect.promise(
          () => new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve)),
        ),
        () =>
          Effect.sync(() => {
            server.close()
            server.closeAllConnections()
          }),
      )
      const address = server.address()

      if (!address || Predicate.isString(address)) throw new Error("Missing desktop endpoint")

      const data: SidecarCredentials.Data = {
        url: "http://127.0.0.1:" + address.port,
        password: null,
        managedRelay: true,
      }

      SidecarCredentials.set(data, renderer)

      const connection = Effect.sync(() => {
        managedConnection()

        return data
      })

      return Service.of({ connection, reconnect: connection, stop: Effect.void })
    }

    const context = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | DesktopCli.Service | DesktopProxy.Service
    >()

    const path = yield* Path.Path
    const client = yield* Effect.promise(() => import("@opencode/client/service"))
    const desktopCli = yield* DesktopCli.Service
    const lifecycle = yield* ApplicationLifecycle.Service
    const shutdown = yield* Shutdown.Service

    const reuse = !app.isPackaged && process.env.OPENCODE_DESKTOP_REUSE_SERVER === "1"

    const state = yield* BackgroundServiceMachine.make({
      probe: Effect.succeed(undefined),
      // A second dev window connects without applying startup settings to the shared service.
      ensure: (mode) => connect(reuse ? "reconnect" : mode, reuse).pipe(Effect.provide(context)),
      publish: (data) => {
        SidecarCredentials.set(data)
        const event = new SidecarChanged({ url: data.url })
        getRendererWindows().forEach((win) => emitIpcEvent(getPrimaryWebContents(win), event))
      },
    })

    const stop = reuse
      ? Effect.void
      : Effect.gen(function* () {
          const cli = yield* desktopCli.resolve
          yield* Effect.tryPromise(() => client.Service.stop({ file: registrationFile(path, cli.version), pty: "clear" }))
        }).pipe(
          Effect.tap(() => Effect.logInfo("v2 CLI background service stopped")),
          Effect.asVoid,
          Effect.catch((error) => Effect.logWarning("failed to stop background service", { error })),
        )

    // Relaunches and update handoffs leave the service available for the next app.
    const remove = yield* shutdown.add({
      stop: Effect.suspend(() =>
        endsApp(lifecycle.state()) && !getKeepServiceRunning() ? state.dispose.pipe(Effect.andThen(stop)) : Effect.void,
      ),
      resume: Effect.void,
    })

    yield* Effect.addFinalizer(() => Effect.sync(remove))

    return Service.of({ connection: state.connection, reconnect: state.reconnect, stop })
  }),
)

const connect = Effect.fn("BackgroundService.connect")(function* (
  mode: BackgroundServiceMachine.ConnectMode,
  reuse: boolean,
) {
  yield* Effect.logInfo("starting v2 background service")
  const path = yield* Path.Path
  const desktopCli = yield* DesktopCli.Service
  const proxy = yield* DesktopProxy.Service
  const runFork = Effect.runForkWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>())
  const isolated = !app.isPackaged && !reuse && process.env.OPENCODE_DESKTOP_ISOLATED_SERVER === "1"
  const cli = yield* desktopCli.resolve
  const version = mode === "initial" ? cli.version : undefined

  if (isolated) process.env.XDG_STATE_HOME = app.getPath("userData")
  // Configuration changes stop the service. Reconnecting an event stream must only resolve its endpoint.

  if (mode === "initial" && extension.serviceCors) {
    const cors = extension.serviceCors()

    const command = [
      ...cli.command,
      "service",
      ...(cors.length === 0 ? ["unset", "cors"] : ["set", "cors", cors.join(",")]),
    ]

    const file = command[0]

    if (!file) return yield* Effect.die("V2 CLI command is empty")
    yield* Effect.logInfo("v2 CLI command started", { command })

    const configured = yield* Effect.tryPromise(async () => {
      const result = await promisify(execFile)(file, command.slice(1), {
        env: { ...process.env, ...proxy.environment(), ...cli.env },
      })

      return { stdout: result.stdout.trim(), stderr: result.stderr.trim() }
    })

    yield* Effect.logInfo("v2 CLI command completed", { command, ...configured })
  }

  const file = reuse
    ? process.env.OPENCODE_DESKTOP_REUSE_SERVICE_FILE || undefined
    : registrationFile(path, cli.version)

  const { fallback } = yield* Effect.promise(() => import("@opencode/client/service"))
  const env = yield* ServiceOptions.env(file ?? fallback())

  const service = yield* Effect.tryPromise(() =>
    ensureProxyService(
      proxy,
      ServiceOptions.ensure({
        cli,
        file,
        version,
        isolated,
        // Match the CLI's precedence when it applies its saved environment after startup.
        env: { ...proxy.environment(), ...env },
        onStart: (reason, previousVersion) =>
          runFork(Effect.logInfo("v2 CLI background service starting", { reason, previousVersion })),
      }),
      mode,
    ),
  )

  const url = new URL(service.url)

  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1"
  yield* Effect.logInfo("v2 CLI background service ready", {
    OPENCODE_SERVER_PASSWORD: service.auth.password,
    version,
    ...endpoint(url.origin),
  })

  // Only packaged and isolated builds run a staged copy; any other binary sits in the source tree.
  // The service now runs the current version, so an older copy at most belongs to a process still exiting.
  if (mode === "initial" && (app.isPackaged || isolated) && cli.binary)
    runFork(
      cleanStages(path.join(app.getPath("userData"), "cli"), cli.binary).pipe(
        Effect.catch((error) => Effect.logError("failed to clean staged v2 CLIs", { error })),
      ),
    )

  const ready = { url: url.origin, password: service.auth.password } satisfies SidecarCredentials.Data

  return ready
})

function registrationFile(path: Path.Path, version: string) {
  return serviceFile({
    version,
    // Packaged servers can share a version across channels; use the channel they were built for.
    server: process.env.OPENCODE_DESKTOP_SERVER_CHANNEL ?? (app.isPackaged ? cliChannel(CHANNEL) : undefined),
    stateHome: process.env.XDG_STATE_HOME ?? path.join(app.getPath("home"), ".local", "state"),
  })
}

function endpoint(url: string | undefined) {
  if (!url || !URL.canParse(url)) return {}
  const parsed = new URL(url)

  return { url, hostname: parsed.hostname, port: parsed.port }
}

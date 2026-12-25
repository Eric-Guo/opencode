export * as DesktopCli from "./desktop-cli"

import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { app } from "electron"
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import installer from "../../../../../install?raw"
import { cliInvocation, cliInstallPath } from "../cli-install"
import { CHANNEL } from "../constants"
import { DesktopPaths } from "../paths"
import { stageExecutable, stageSigmaNative, stageWindowsNative } from "./cli-stages"
import { parseCliVersion, stageName } from "./cli-version"
import { DesktopCliState } from "./desktop-cli-state"
import { nodeExecArgv } from "../../../../cli/src/node/target"

const execFileAsync = promisify(execFile)

// The first `--version` after an update can take several seconds while antivirus scans the executable.
const RUN_TIMEOUT_MS = 30_000

export interface Resolved {
  readonly version: string
  readonly command: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly binary?: string
  readonly wslBuild?: { readonly script: string; readonly output: string }
}

export interface Interface {
  readonly resolve: Effect.Effect<Resolved>
  readonly install: Effect.Effect<string, Error>
}

export class Service extends Context.Service<Service, Interface>()("opencode/desktop/DesktopCli") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const path = yield* Path.Path

    // A failed lookup (for example a stage copy that antivirus held open) runs again on the next use.
    const resolve = yield* DesktopCliState.make(
      make().pipe(Effect.provide(yield* Effect.context<FileSystem.FileSystem | Path.Path>()), Effect.orDie),
    )

    const install = Effect.gen(function* () {
      if (!app.isPackaged && process.env.SIGMA_LITE_ROOT)
        return yield* Effect.fail(new Error("Managed desktop cannot install the CLI"))

      if (process.platform !== "darwin") return yield* Effect.fail(new Error("CLI installation requires macOS"))
      const cli = yield* resolve

      if (!cli.binary) return yield* Effect.fail(new Error("Bundled CLI executable is unavailable"))
      const home = app.getPath("home")
      yield* runInstaller(cli.binary, home)

      return path.join(home, ".opencode", "bin", "opencode")
    })

    return Service.of({ resolve, install })
  }),
)

const make = Effect.fn("DesktopCli.resolve")(function* () {
  const path = yield* Path.Path
  const development = !app.isPackaged && process.env.OPENCODE_DESKTOP_CLI_DEV
  const version = process.env.OPENCODE_VERSION ?? "local"

  const cli = development
    ? {
        version,
        command: [
          process.env.OPENCODE_DESKTOP_NODE ?? "node",
          ...nodeExecArgv,
          path.join(development, "dist-node/opencode.mjs"),
        ],
        binary: undefined,
      }
    : yield* resolveBundledCli(!app.isPackaged && process.env.OPENCODE_DESKTOP_ISOLATED_SERVER === "1")

  return {
    ...cli,
    wslBuild:
      app.isPackaged || !process.env.OPENCODE_DESKTOP_WSL_CLI_BUILD || !process.env.OPENCODE_DESKTOP_WSL_CLI_OUTPUT
        ? undefined
        : {
            script: process.env.OPENCODE_DESKTOP_WSL_CLI_BUILD,
            output: process.env.OPENCODE_DESKTOP_WSL_CLI_OUTPUT,
          },
  } satisfies Resolved
})

const resolveBundledCli = Effect.fn("DesktopCli.resolveBundled")(function* (isolated: boolean) {
  const path = yield* Path.Path
  const paths = yield* DesktopPaths.resolve(app.getAppPath())

  // Managed enrollment already verified the serving image, including Lite-first startup.
  const managed =
    app.isPackaged && import.meta.env.OPENCODE_SIGMA_MANAGED
      ? yield* Effect.promise(() => import("../lifecycle/employee"))
      : undefined

  const active = managed?.managedConnection()

  const bundled = app.isPackaged
    ? (active?.binary ?? path.join(process.resourcesPath, executableName()))
    : path.join(
        paths.developmentResourcesRoot,
        isolated || process.env.OPENCODE_DESKTOP_REUSE_SERVER === "1" ? developmentExecutableName() : executableName(),
      )

  yield* Effect.logInfo("v2 CLI executable resolved", { bundled, packaged: app.isPackaged })
  const version = active?.version ?? parseCliVersion(yield* run(bundled, ["--version"]))
  yield* Effect.logInfo("v2 CLI executable verified", { version })

  if (!app.isPackaged && process.env.SIGMA_LITE_ROOT) return { version, binary: bundled, ...cliInvocation(bundled) }

  const binary =
    active?.binary ??
    (app.isPackaged
      ? yield* installCli(bundled, app.getVersion(), version)
      : isolated
        ? yield* installCli(bundled, version, version)
        : bundled)

  if (app.isPackaged && (process.platform === "darwin" || process.platform === "win32")) {
    const fs = yield* FileSystem.FileSystem

    const source = path.join(
      process.resourcesPath,
      process.platform === "win32" ? "opencode-native.exe" : "opencode-native",
    )

    if (yield* fs.exists(source)) {
      const native =
        process.platform !== "win32"
          ? source
          : active
            ? yield* stageSigmaNative(source, binary, version)
            : yield* stageWindowsNative(source, binary)

      yield* Effect.logInfo("v2 native CLI selected", { native, server: binary, version })

      return { version, binary, ...cliInvocation(binary, { path: native, channel: CHANNEL }) }
    }
  }

  return { version, binary, ...cliInvocation(binary) }
})

const ExecFailure = Schema.Struct({ stdout: Schema.optional(Schema.String), stderr: Schema.optional(Schema.String) })

const installCli = Effect.fn("DesktopCli.install")(function* (source: string, version: string, cliVersion: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  // x64 and ARM64 installers share userData on Windows ARM64, so a same-version switch must not reuse the other copy.
  const stage = stageName(version, process.arch, app.isPackaged ? CHANNEL : undefined)

  const preferred = app.isPackaged
    ? cliInstallPath(app.getPath("userData"), stage)
    : path.join(app.getPath("userData"), "cli", stage, executableName())

  const installed = yield* fs.exists(preferred)

  const installedVersion = installed
    ? yield* Effect.tryPromise(() => execFileAsync(preferred, ["--version"], { windowsHide: true })).pipe(
        Effect.map((result) => parseCliVersion(result.stdout.trim())),
        Effect.orElseSucceed(() => undefined),
      )
    : undefined

  const destination =
    app.isPackaged && installed && installedVersion !== cliVersion
      ? cliInstallPath(app.getPath("userData"), `${stage}-${cliVersion}`)
      : preferred

  if (destination !== preferred)
    yield* Effect.logInfo("v2 CLI staged executable version differs", {
      path: preferred,
      installedVersion,
      bundledVersion: cliVersion,
      replacement: destination,
    })

  return yield* stageExecutable(source, destination)
})

const run = Effect.fn("DesktopCli.run")(function* (binary: string, args: string[]) {
  yield* Effect.logInfo("v2 CLI command started", { binary, args })

  const result = yield* Effect.tryPromise(() =>
    execFileAsync(binary, args, { windowsHide: true, timeout: RUN_TIMEOUT_MS }),
  ).pipe(
    Effect.tapError((error) => {
      const output = Option.getOrUndefined(Schema.decodeUnknownOption(ExecFailure)(error.cause))

      return Effect.logError("v2 CLI command failed", {
        args,
        error: error.cause instanceof Error ? error.cause.message : String(error.cause),
        stdout: output?.stdout?.trim() ?? "",
        stderr: output?.stderr?.trim() ?? "",
      })
    }),
  )

  const stdout = result.stdout.trim()
  const stderr = result.stderr.trim()
  yield* Effect.logInfo("v2 CLI command completed", { args, stdout, stderr })

  return stdout
})

// The installer runs `opencode --version`, which can take several seconds on first run while Gatekeeper scans it.
const INSTALL_TIMEOUT_MS = 60_000

const runInstaller = Effect.fn("DesktopCli.installForUser")(function* (binary: string, home: string) {
  yield* Effect.callback<void, Error>((resume) => {
    const child = spawn("/bin/bash", ["-s", "--", "--binary", binary], {
      env: { ...process.env, HOME: home },
      stdio: ["pipe", "ignore", "pipe"],
    })

    let stderr = ""
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => resume(Effect.fail(error)))
    child.on("close", (code) => {
      if (code === 0) return resume(Effect.void)
      resume(Effect.fail(new Error(stderr.trim() || `CLI installer exited with code ${code}`)))
    })
    // bash can exit before it read the whole script; its `close` reports the failure.
    child.stdin.on("error", () => {})
    child.stdin.end(installer)

    // A timeout or the app quitting leaves no installer writing into ~/.opencode behind.
    return Effect.sync(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    })
  }).pipe(
    Effect.timeoutOrElse({
      duration: INSTALL_TIMEOUT_MS,
      orElse: () => Effect.fail(new Error("CLI installation timed out")),
    }),
  )
})

function executableName() {
  return process.platform === "win32" ? "opencode-cli.exe" : "opencode-cli"
}

function developmentExecutableName() {
  return process.platform === "win32" ? "opencode-cli-dev.exe" : "opencode-cli-dev"
}

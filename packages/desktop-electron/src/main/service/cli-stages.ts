import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { Effect, FileSystem, Path } from "effect"

// Each version and architecture stages its own copy of the CLI, and only the current one (plus any adopted
// beta server still running) is kept: a downgrade stages its copy anew. Windows refuses to delete an executable
// that has not exited yet, so a failed removal is logged and retried on the next launch.
export const cleanStages = Effect.fn("DesktopCli.cleanStages")(function* (
  root: string,
  binary: string,
  options?: { readonly keep?: ReadonlyArray<string> },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const current = path.dirname(binary)
  // Packaged CLIs live directly in cli/. Walking one level above them would delete desktop user data.

  if (path.dirname(current) !== root) return
  const keep = new Set([path.basename(current), ...(options?.keep ?? [])])
  const entries = yield* fs.readDirectory(root)
  yield* Effect.forEach(
    entries,
    Effect.fnUntraced(function* (entry) {
      if (keep.has(entry)) return
      const target = path.join(root, entry)
      const stat = yield* fs.stat(target).pipe(Effect.orElseSucceed(() => undefined))

      if (stat?.type !== "Directory") return
      yield* fs
        .remove(target, { recursive: true, force: true })
        .pipe(Effect.catch((error) => Effect.logError("failed to clean staged v2 CLI", { path: target, error })))
    }),
    { concurrency: "unbounded" },
  )
})

// Windows keeps the Rust launcher open until the server exits, including during desktop updates.
export function stageWindowsNative(source: string, server: string) {
  return stageExecutable(source, server.replace(/\.exe$/i, "-native.exe"))
}

async function digest(file: string) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

// Multiple dev builds share a Sigma release name. Compare the actual bytes before
// reusing either the Node binary or its Windows native companion.
export function stageSigma(source: string, destination: string) {
  return stageExecutable(source, destination, true).pipe(
    Effect.catch((error) =>
      // A previous Windows CLI may still have the destination open.
      Effect.logWarning("Using packaged SigmaAgents executable", { source, error }).pipe(Effect.as(source)),
    ),
  )
}

export const stageExecutable = Effect.fn("DesktopCli.stageExecutable")(function* (
  source: string,
  destination: string,
  verify = false,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const installed = yield* fs.exists(destination)

  const reuse =
    installed &&
    (!verify || (yield* Effect.tryPromise(async () => (await digest(source)) === (await digest(destination)))))

  if (reuse) {
    yield* Effect.logInfo("v2 CLI staged executable reused", { path: destination })

    return destination
  }

  const temp = destination + `.${process.pid}.tmp`
  yield* fs.makeDirectory(path.dirname(destination), { recursive: true })
  yield* fs.copyFile(source, temp)

  if (process.platform !== "win32") yield* fs.chmod(temp, 0o755)
  yield* fs
    .rename(temp, destination)
    .pipe(Effect.catch((error) => fs.remove(temp, { force: true }).pipe(Effect.andThen(Effect.fail(error)))))
  yield* Effect.logInfo("v2 CLI executable staged", { source, path: destination })

  return destination
})

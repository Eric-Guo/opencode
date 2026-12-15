import { Effect } from "effect"
import path from "node:path"
import { OPENCODE_CHANNEL } from "./version"

export function databasePath(data: string) {
  const filename =
    process.env.OPENCODE_DB ??
    (["latest", "dev", "beta", "next", "prod"].includes(OPENCODE_CHANNEL) ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
      ? "opencode-eric_dev.db"
      : `opencode-${OPENCODE_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  return filename === ":memory:" ? filename : path.resolve(data, filename)
}

// Desktop and standalone servers use separate registrations. On macOS and
// Windows hold a SQLite write reservation on a sibling file for the server's
// lifetime. A crash releases it without locking the history database itself.
export const claimHistory = Effect.fn("claimHistory")(function* (file: string) {
  if ((process.platform !== "darwin" && process.platform !== "win32") || path.basename(file) !== "opencode-eric_dev.db")
    return
  const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"))
  const lock = yield* Effect.acquireRelease(
    Effect.try(() => new DatabaseSync(file + ".service-lock")),
    (lock) => Effect.sync(() => lock.close()),
  )
  yield* Effect.try({
    try: () => lock.exec("BEGIN IMMEDIATE"),
    catch: (cause) =>
      Object.assign(new Error("Cannot reserve shared history. Stop the other OpenCode service first.", { cause }), {
        name: "ProcessOwnerBusy",
      }),
  })
})

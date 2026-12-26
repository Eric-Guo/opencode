import { OpenCode, type SessionInfo } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect, Option, Stream } from "effect"
import { EOL } from "node:os"
import { Commands, Server, Standalone } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.session.list")(function* (
  input: Runtime.Input<typeof Commands.commands.session.commands.list>,
) {
  const sharing = Option.getOrUndefined(input.workspaceSharing)
  if (sharing !== undefined) {
    const server = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
    const standalone = yield* Effect.serviceOption(Standalone)

    if (Option.isSome(server) || Option.getOrElse(standalone, () => false))
      throw new Error("--workspace-sharing cannot be combined with --server or --standalone")
    const { FileSharing } = yield* Effect.promise(() => import("../../../services/workspace-sharing/owner"))
    const client = yield* Effect.tryPromise(() => FileSharing.connect(sharing))
    const reply = yield* Effect.tryPromise(() =>
      client.request({ op: "sessions", directory: process.cwd(), limit: Option.getOrElse(input.maxCount, () => 100) }),
    )
    if (reply.error) throw new Error(reply.error)
    const sessions = reply.sessions as SessionInfo[]
    process.stdout.write(
      (input.format === "json"
        ? JSON.stringify(
            sessions.map((session) => ({
              id: session.id,
              title: session.title,
              updated: session.time.updated,
              created: session.time.created,
              projectId: session.projectID,
              directory: session.location.directory,
            })),
            null,
            2,
          )
        : formatList(sessions)) + EOL,
    )
    return
  }
  const server = yield* ServerConnection.resolve()
  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
  const location = yield* Effect.tryPromise({
    try: (signal) => client.location.get({ location: { directory: process.cwd() } }, { signal }),
    catch: (cause) => cause,
  })
  // A checkout can retain sessions under an earlier project ID after its Git origin changes.
  const limit = Option.getOrElse(input.maxCount, () => 100)
  const filters = { parentID: null, order: "desc", limit } as const
  const pages = yield* Effect.tryPromise({
    try: (signal) =>
      Promise.all([
        client.session.list({ ...filters, project: location.project.id }, { signal }),
        client.session.list({ ...filters, directory: location.project.directory }, { signal }),
      ]),
    catch: (cause) => cause,
  })
  const unique = new Map(pages.flatMap((page) => page.data.map((session) => [session.id, session] as const)))
  const sessions = [...unique.values()]
    .sort((a, b) => b.time.updated - a.time.updated || (a.id < b.id ? 1 : -1))
    .slice(0, limit)
  if (input.format === "table" && sessions.length === 0) return
  const output =
    (input.format === "json"
      ? JSON.stringify(
          sessions.map((session) => ({
            id: session.id,
            title: session.title,
            updated: session.time.updated,
            created: session.time.created,
            projectId: session.projectID,
            directory: session.location.directory,
          })),
          null,
          2,
        )
      : formatList(sessions)) + EOL
  const write = Effect.tryPromise(
    () =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(output, (error) => (error ? reject(error) : resolve()))
      }),
  )
  if (!process.stdout.isTTY || Option.isSome(input.maxCount) || input.format === "json") {
    yield* write
    return
  }

  const { AppProcess } = yield* Effect.promise(() => import("@opencode/util/process"))
  const { LayerNode } = yield* Effect.promise(() => import("@opencode/util/effect/layer-node"))
  const { ChildProcess } = yield* Effect.promise(() => import("effect/process"))
  yield* Effect.gen(function* () {
    const processService = yield* AppProcess.Service
    const pager = yield* processService
      .spawn(
        ChildProcess.make(
          process.platform === "win32" ? "cmd" : "less",
          process.platform === "win32" ? ["/c", "more"] : ["-R", "-S"],
          {
            stdin: Stream.make(new TextEncoder().encode(output)),
            stdout: "inherit",
            stderr: "inherit",
          },
        ),
      )
      .pipe(Effect.option)
    if (Option.isNone(pager)) {
      yield* write
      return
    }
    yield* pager.value.exitCode
  }).pipe(Effect.provide(LayerNode.compile(AppProcess.node)))
})

export default Runtime.handler(Commands.commands.session.commands.list, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)

function formatList(sessions: ReadonlyArray<SessionInfo>) {
  return sessions
    .map((session) =>
      [
        session.id,
        (session.title ?? "Untitled session").replace(/[\r\n\t]/g, " "),
        new Date(session.time.updated).toLocaleString(),
      ].join("\t"),
    )
    .join(EOL)
}

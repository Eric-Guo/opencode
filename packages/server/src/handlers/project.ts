import { MyTodo } from "@opencode/core/my-todo"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { ProjectNotFoundError } from "@opencode/protocol/errors"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { isAbsolute } from "node:path"
import { Api } from "../api"
import { requestRef } from "../location"

export const ProjectHandler = HttpApiBuilder.group(Api, "server.project", (handlers) =>
  Effect.gen(function* () {
    const draftProject = yield* makeDraftProject
    return handlers
      .handle("project.list", (ctx) =>
        Effect.gen(function* () {
          const projects = yield* Project.Service
          if (ctx.request.headers["x-sigma-draft"] !== "1" || !(yield* MyTodo.Catalog))
            return yield* projects.list(ctx.query)
          const directory = requestRef(ctx.request, "").directory
          const project = yield* draftProject(directory)
          if (project === null) return HttpServerResponse.empty({ status: 503 })
          return HttpServerResponse.jsonUnsafe(project ? [project] : [], { headers: { "cache-control": "no-store" } })
        }),
      )
      .handle("project.update", (ctx) =>
        Effect.gen(function* () {
          const project = yield* Project.Service
          const revision = ctx.request.headers["x-sigma-if-updated"]
          const expected =
            revision !== undefined && ctx.payload.myTodo && (yield* MyTodo.Catalog) ? Number(revision) : undefined
          if (expected !== undefined && !Number.isSafeInteger(expected))
            return HttpServerResponse.empty({ status: 400 })
          return yield* project.update({ ...ctx.payload, projectID: ctx.params.projectID }, expected).pipe(
            Effect.catchTag("Project.NotFoundError", () =>
              expected !== undefined
                ? Effect.succeed(HttpServerResponse.empty({ status: 412 }))
                : Effect.fail(
                    new ProjectNotFoundError({
                      projectID: ctx.params.projectID,
                      message: `Project not found: ${ctx.params.projectID}`,
                    }),
                  ),
            ),
          )
        }),
      )
  }),
)

// A location lookup would create the very row whose absence we need to establish.
// Use the same repository discovery as Session.create, including linked worktrees.
export const makeDraftProject = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const projects = yield* Project.Service
  return Effect.fn("Project.draft")(function* (directory: AbsolutePath) {
    if (!isAbsolute(directory) || !(yield* fs.isDir(directory))) return null
    const owner = yield* projects.resolve(directory, { persist: false })
    const rows = yield* projects.list({ archived: true })
    const saved = rows.find((row) => row.id === owner.id)
    if (saved) return saved
    // Repository discovery can fall back to a directory ID when git fails.
    if (!owner.vcs && (yield* Project.root(fs, directory))) return null
    if (rows.some((row) => row.canonical === owner.canonical || row.sandboxes.includes(owner.directory))) return null
    return undefined
  })
})

export * as MyTodo from "./my-todo"

import { MyTodo } from "@opencode/schema/my-todo"
import { Context, Effect, Schema } from "effect"
import { Project } from "./project"

const Response = Schema.Struct({
  grouped_by_date: Schema.Record(
    Schema.String,
    Schema.Struct({
      projects: Schema.Array(
        Schema.Struct({
          project_id: MyTodo.Project.fields.project_id,
          name: Schema.String,
          work_packages: Schema.Array(Schema.Struct({ work_package_id: MyTodo.Project.fields.work_package_id })),
        }),
      ),
    }),
  ),
})

export function projects(value: unknown) {
  const data = Schema.decodeUnknownSync(Response)(value)
  const grouped = new Map<number, MyTodo.Project>()
  Object.entries(data.grouped_by_date)
    .sort(([a], [b]) => b.localeCompare(a))
    .forEach(([, day]) => {
      day.projects.forEach((project) => {
        project.work_packages.forEach((work) => {
          const previous = grouped.get(project.project_id)
          if (previous && previous.work_package_id >= work.work_package_id) return
          grouped.set(project.project_id, {
            project_id: project.project_id,
            project_name: previous?.project_name ?? project.name,
            work_package_id: work.work_package_id,
          })
        })
      })
    })
  const seen = new Set<number>()
  return [...grouped.values()].filter((project) => {
    if (seen.has(project.work_package_id)) return false
    seen.add(project.work_package_id)
    return true
  })
}

export const Catalog = Context.Reference<(() => ReturnType<typeof lookup>) | undefined>("@opencode/MyTodo/Catalog", {
  defaultValue: () => undefined,
})

export const list = Effect.fn("MyTodo.list")(function* () {
  const catalog = yield* Catalog
  if (catalog) return yield* catalog()
  const token = process.env.THAPE_SSO_BEARER_API_KEY
  if (!token) return []
  return yield* lookup(token)
})

export function lookup(token: string, grant?: { read: () => { status: string }; signal: AbortSignal }) {
  return Effect.gen(function* () {
    if (grant && grant.read().status !== "verified") return yield* Effect.fail("missing" as const)
    const timeout = AbortSignal.timeout(10_000)
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch("https://plm.thape.com.cn/my_todo.json", {
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json; charset=utf-8",
            Authorization: `Bearer ${token}`,
          },
          redirect: "error",
          signal: grant ? AbortSignal.any([timeout, grant.signal]) : timeout,
        }),
      catch: () => "unavailable" as const,
    })
    if (response.status === 401 || response.status === 403) return yield* Effect.fail("denied" as const)
    if (!response.ok) return yield* Effect.fail("unavailable" as const)
    const result = yield* Effect.tryPromise({
      try: async () => projects(await response.json()),
      catch: () => "unavailable" as const,
    })
    if (grant && grant.read().status !== "verified") return yield* Effect.fail("missing" as const)
    return result
  })
}

export const selected = Effect.fn("MyTodo.selected")(function* (projectID: Project.ID) {
  const projects = yield* Project.Service
  return (yield* projects.list()).find((project) => project.id === projectID)?.myTodo ?? null
})

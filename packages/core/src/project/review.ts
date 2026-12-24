export * as ProjectReview from "./review.js"

import { MyTodo } from "@opencode/schema/my-todo"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { and, desc, eq, sql } from "drizzle-orm"
import { Context, Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "../session/sql.js"
import { ProjectSchema } from "./schema.js"
import { ProjectTable } from "./sql.js"

const Choice = Schema.Struct({
  project: ProjectSchema.ID,
  revision: Schema.Int,
  ...MyTodo.Project.fields,
})
export type Choice = typeof Choice.Type
export type Review = {
  session: Session.ID
  message?: SessionMessage.ID
  expires?: number
  choice: Choice | null | undefined
}

// Only installed around the two writes of a supervised start. A missing
// review on replay is distinct from a positively verified unsaved folder.
export const Current = Context.Reference<Review | undefined>("@opencode/ProjectReview", {
  defaultValue: () => undefined,
})

export class Changed extends Error {}

// Bus runs local commit hooks after projection and before SQLite commits.
// Like a conflicting projection, a rejected check rolls back the whole event.
export const check = Effect.fn("ProjectReview.check")(function* (
  db: Database.Interface["db"],
  session: Session.ID,
  message?: SessionMessage.ID,
) {
  const review = yield* Current
  if (!review || review.session !== session || (message && review.message && review.message !== message)) return
  // A different ID may only be an ordinary follow-up after the first
  // user message exists. An empty adopted session still needs its review.
  if (message && !review.message) {
    const previous = yield* db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, session), eq(SessionMessageTable.type, "user")))
      .get()
      .pipe(Effect.orDie)
    if (previous) return
  }
  const row = yield* db
    .select({ project: ProjectTable })
    .from(SessionTable)
    .innerJoin(ProjectTable, eq(ProjectTable.id, SessionTable.project_id))
    .where(eq(SessionTable.id, session))
    .get()
    .pipe(Effect.orDie)
  const choice = review.choice
  if (
    !row ||
    choice === undefined ||
    (review.expires !== undefined && Date.now() >= review.expires) ||
    (choice
      ? row.project.id !== choice.project ||
        row.project.time_updated !== choice.revision ||
        row.project.project_id !== choice.project_id ||
        row.project.work_package_id !== choice.work_package_id ||
        row.project.project_name !== choice.project_name
      : row.project.work_package_id !== null)
  )
    return yield* Effect.die(new Changed())
})

// Only the reviewed user message owns the snapshot. A later ordinary prompt
// in that session goes back to live project selection.
export const latest = Effect.fn("ProjectReview.latest")(function* (
  db: Database.Interface["db"],
  session: Session.Info,
  user?: SessionMessage.ID,
) {
  // sigmaDraft identifies the supervised session. Withdrawal can leave the
  // original ID unused. The admitted message itself carries the checked choice.
  if (session.metadata?.sigmaDraft === undefined || session.parentID) return
  const query = user
    ? db
        .select({
          choice: sql<string>`json_extract(${SessionInboxTable.payload}, '$.metadata.sigmaPLM')`,
        })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, session.id), eq(SessionInboxTable.id, user)))
    : db
        .select({
          choice: sql<string>`json_extract(${SessionMessageTable.data}, '$.metadata.sigmaPLM')`,
        })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, session.id), eq(SessionMessageTable.type, "user")))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
  const row = yield* query.get().pipe(Effect.orDie)
  if (!row?.choice) return
  return Schema.decodeUnknownOption(Schema.fromJsonString(Choice))(row.choice).pipe(Option.getOrUndefined)
})

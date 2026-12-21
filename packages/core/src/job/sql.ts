import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Timestamps } from "../database/schema.sql.js"
import { SessionTable } from "../session/sql.js"
import type { Job } from "../job.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"

export const JobTable = sqliteTable(
  "job",
  {
    notification_id: text().$type<SessionMessage.ID>().primaryKey(),
    id: text().notNull(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    child_session_id: text().$type<SessionSchema.ID>(),
    kind: text().notNull(),
    title: text(),
    status: text().$type<Job.Status>().notNull(),
    output: text(),
    error: text(),
    recovery: text({ mode: "json" }).$type<Job.Recovery>().notNull(),
    ...Timestamps,
  },
  (table) => [
    index("job_session_idx").on(table.session_id),
    index("job_child_session_idx").on(table.child_session_id),
    index("job_id_idx").on(table.id),
  ],
)

// Notification rows are consumed. This relationship lasts only as long as both sessions.
export const SubagentLinkTable = sqliteTable(
  "subagent_link",
  {
    child_id: text().$type<SessionSchema.ID>().primaryKey().references(() => SessionTable.id, { onDelete: "cascade" }),
    parent_id: text().$type<SessionSchema.ID>().notNull().references(() => SessionTable.id, { onDelete: "cascade" }),
    agent: text().notNull(),
  },
  (table) => [index("subagent_link_parent_idx").on(table.parent_id)],
)

// Quiet stops have no report row. Keep a separate intent until the recursive
// interruption finishes. Concurrent stops release only their own intent.
export const SessionStopTable = sqliteTable("session_stop", {
  id: text().$type<SessionMessage.ID>().primaryKey(),
  session_id: text()
    .$type<SessionSchema.ID>()
    .notNull()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
})

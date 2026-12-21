export * as SessionStopTree from "./stop-tree.js"

import { Effect } from "effect"
import { CodeModeAgents } from "../codemode/agents.js"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
import type { NotFoundError } from "./error.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"

export type Stop = (sessionID: SessionSchema.ID, preserve?: SessionMessage.ID) => Effect.Effect<void>

// A held Job may be running a new drain when cancelled. Shutdown interrupts the
// same waiting fiber without cancelling the Job and must leave its claim intact.
export const interruptOnCancel = (
  jobs: Job.Interface,
  id: SessionSchema.ID,
  interrupt?: Session.Interface["interrupt"],
) =>
  Effect.onInterrupt(() =>
    jobs.isCancelled(id).pipe(Effect.flatMap((cancelled) => (cancelled && interrupt ? interrupt(id) : Effect.void))),
  )

export type Sessions = {
  readonly inbox: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: SessionMessage.ID }>, unknown>
  readonly cancelInbox: (input: {
    readonly sessionID: SessionSchema.ID
    readonly inboxID: SessionMessage.ID
  }) => Effect.Effect<void, unknown>
  readonly list: (input: {
    readonly parentID: SessionSchema.ID
    readonly limit: number
    readonly cursor?: Session.ListCursor
  }) => Effect.Effect<
    { readonly data: ReadonlyArray<{ readonly id: SessionSchema.ID }>; readonly cursor?: { next?: Session.ListCursor } },
    unknown
  >
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<unknown>
  readonly wait: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError>
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
}

export const make = (sessions: Sessions, jobs: Job.Interface) => {
  const cancelPendingInbox = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      const pending = yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => []))
      yield* Effect.forEach(
        pending,
        (item) => sessions.cancelInbox({ sessionID, inboxID: item.id }).pipe(Effect.ignore),
        { discard: true },
      )
    })

  // Collect IDs before modifying the tree. Interrupting a child can change
  // its position in Session.list, which orders siblings by update time.
  const children = Effect.fnUntraced(function* (parentID: SessionSchema.ID) {
    const ids = new Set<SessionSchema.ID>()
    let cursor: Session.ListCursor | undefined
    do {
      const page = yield* sessions.list({ parentID, limit: 1000, cursor }).pipe(Effect.orDie)
      for (const item of page.data) ids.add(item.id)
      cursor = page.data.length === 1000 ? page.cursor?.next : undefined
    } while (cursor)
    return ids
  })

  // Stops and joins everything a worker owns: queued inbox items, background jobs, its active execution, and any
  // descendants. Marks children stopping before cancelling their jobs so no late settlement reports to a parent, and
  // cancels jobs quietly so a notifier that runs after the marks are gone still sends nothing.
  const visit = (sessionID: SessionSchema.ID, root: boolean, preserve?: SessionMessage.ID): Effect.Effect<void> =>
    Effect.gen(function* () {
      CodeModeAgents.markStopping(sessionID)
      return yield* Effect.gen(function* () {
        // Mark stopping before any I/O. A held caller cancellation already has
        // a durable report. A quiet stop needs one intent across all siblings.
        const release = root && !preserve ? yield* jobs.beginStop(sessionID) : Effect.void
        const stoppedChildren = new Set<SessionSchema.ID>()
        while (true) {
          yield* cancelPendingInbox(sessionID)
          const knownChildren = yield* children(sessionID)
          for (const id of knownChildren) CodeModeAgents.markStopping(id)
          yield* Effect.gen(function* () {
            yield* jobs.cancelSession(sessionID, { quiet: true, preserve })
            yield* sessions.interrupt(sessionID)
            yield* sessions.wait(sessionID).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
            yield* jobs.cancelSession(sessionID, { quiet: true, preserve })
            for (const id of yield* children(sessionID)) {
              stoppedChildren.add(id)
              yield* visit(id, false)
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const id of knownChildren) CodeModeAgents.unmarkStopping(id)
              }),
            ),
          )
          const remainingInbox = yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => []))
          const stillActive = (yield* sessions.active).has(sessionID)
          const hasNewChild = [...(yield* children(sessionID))].some((id) => !stoppedChildren.has(id))
          if (remainingInbox.length === 0 && !stillActive && !hasNewChild) return yield* release
        }
      }).pipe(Effect.ensuring(Effect.sync(() => CodeModeAgents.unmarkStopping(sessionID))))
    })

  const stopTree: Stop = (sessionID, preserve) => visit(sessionID, true, preserve)
  return { cancelPendingInbox, stopTree }
}

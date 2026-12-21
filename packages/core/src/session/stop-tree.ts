export * as SessionStopTree from "./stop-tree.js"

import { Effect } from "effect"
import { CodeModeAgents } from "../codemode/agents.js"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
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

type Sessions = Pick<Session.Interface, "active" | "inbox" | "cancelInbox" | "interrupt" | "wait"> & {
  readonly list: (input: { parentID: SessionSchema.ID; limit: number }) => Effect.Effect<
    { data: SessionSchema.Info[] },
    Session.InvalidListCursorError
  >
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
          const knownChildren = yield* sessions.list({ parentID: sessionID, limit: 1000 }).pipe(Effect.orDie)
          for (const item of knownChildren.data) CodeModeAgents.markStopping(item.id)
          yield* Effect.gen(function* () {
            yield* jobs.cancelSession(sessionID, { quiet: true, preserve })
            yield* sessions.interrupt(sessionID)
            yield* sessions.wait(sessionID).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
            yield* jobs.cancelSession(sessionID, { quiet: true, preserve })
            const children = yield* sessions.list({ parentID: sessionID, limit: 1000 }).pipe(Effect.orDie)
            for (const item of children.data) {
              stoppedChildren.add(item.id)
              yield* visit(item.id, false)
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const item of knownChildren.data) CodeModeAgents.unmarkStopping(item.id)
              }),
            ),
          )
          const remainingInbox = yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => []))
          const stillActive = (yield* sessions.active).has(sessionID)
          const nextChildren = yield* sessions.list({ parentID: sessionID, limit: 1000 }).pipe(Effect.orDie)
          const hasNewChild = nextChildren.data.some((item) => !stoppedChildren.has(item.id))
          if (remainingInbox.length === 0 && !stillActive && !hasNewChild) return yield* release
        }
      }).pipe(Effect.ensuring(Effect.sync(() => CodeModeAgents.unmarkStopping(sessionID))))
    })

  const stopTree: Stop = (sessionID, preserve) => visit(sessionID, true, preserve)
  return { cancelPendingInbox, stopTree }
}

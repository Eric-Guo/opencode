export * as PluginDiagnostics from "./diagnostics.js"

import { Cause, Clock, Effect, Exit, Fiber, Option } from "effect"
import { Location } from "../location.js"

// Warn before desktop requests reach their response-header deadline.
const warningAfterMs = 10_000

export const logSlow =
  (operation: string, fields?: Record<string, string | undefined>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const location = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
      const details = { operation, directory: location?.directory, workspaceID: location?.workspaceID, ...fields }
      const started = yield* Clock.monotonicTimeNanos
      const elapsed = Clock.monotonicTimeNanos.pipe(Effect.map((now) => Number((now - started) / 1_000_000n)))

      return yield* Effect.acquireUseRelease(
        Effect.sleep(warningAfterMs).pipe(
          Effect.andThen(elapsed),
          Effect.flatMap((elapsedMs) => Effect.logWarning("plugin operation still pending", { ...details, elapsedMs })),
          Effect.forkChild({ startImmediately: true, uninterruptible: false }),
        ),
        () => effect,
        (warning, exit) =>
          Fiber.interrupt(warning).pipe(
            Effect.andThen(elapsed),
            Effect.flatMap((elapsedMs) => {
              if (elapsedMs < warningAfterMs) return Effect.void

              const outcome = Exit.isSuccess(exit)
                ? "succeeded"
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "cancelled"
                  : "failed"
              return Effect.logInfo("slow plugin operation settled", { ...details, elapsedMs, outcome })
            }),
          ),
      )
    })

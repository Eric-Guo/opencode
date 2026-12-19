import type { OpenCodeClient } from "@opencode/client"
import { Effect, Schedule } from "effect"

// Catalog reads return whatever is loaded, and a cold Location lists no plugins until its first activation.
// Agent discovery scans configuration directories and can outlast the first visible plugin.
export const waitForPlugins = (client: OpenCodeClient, directory: string, required?: string) =>
  Effect.tryPromise((signal) => client.plugin.list({ location: { directory } }, { signal })).pipe(
    Effect.repeat({
      until: (plugins) => (required ? plugins.data.some((plugin) => plugin.id === required) : plugins.data.length > 0),
      schedule: Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: required ? "15 seconds" : "5 seconds" })),
    }),
    Effect.ignore,
  )

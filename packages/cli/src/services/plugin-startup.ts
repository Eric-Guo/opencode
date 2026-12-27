import type { OpenCodeClient } from "@opencode/client"
import { EOL } from "node:os"
import { Duration, Effect, Schedule, Schema } from "effect"

export class PluginsNotLoadedError extends Schema.TaggedError<PluginsNotLoadedError>()("PluginsNotLoadedError", {
  directory: Schema.String,
  timeout: Schema.String,
  required: Schema.optional(Schema.String),
}) {
  override get message() {
    const reason = this.required ? `Plugin ${this.required} was not active` : "No plugins were active"
    return `${reason} in ${this.directory} after ${this.timeout}, so the result would be incomplete`
  }
}

// Catalog reads return whatever is loaded, and a cold Location lists no plugins until its first activation.
// Agent discovery scans configuration directories and can outlast the first visible plugin.
export const waitForAgentConfig = (client: OpenCodeClient, directory: string) =>
  waitForPlugins(client, directory, "15 seconds", "opencode.config.agent")

export const waitForPlugins = (
  client: OpenCodeClient,
  directory: string,
  timeout: Duration.Input = "5 seconds",
  required?: string,
) =>
  Effect.tryPromise((signal) => client.plugin.list({ location: { directory } }, { signal })).pipe(
    Effect.map((plugins) =>
      required ? plugins.data.some((plugin) => plugin.id === required) : plugins.data.length > 0,
    ),
    Effect.repeat({
      until: (ready) => ready,
      schedule: Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: timeout })),
    }),
    // A failed request is left to the read that follows, which reports it.
    Effect.orElseSucceed(() => true),
    Effect.flatMap((ready) =>
      ready
        ? Effect.void
        : Effect.fail(
            new PluginsNotLoadedError({
              directory,
              required,
              timeout: Duration.format(Duration.fromInputUnsafe(timeout)),
            }),
          ),
    ),
  )

// For commands that print a catalog for scripts: report the timeout on stderr and exit non-zero instead of printing.
export const reportPluginsNotLoaded = Effect.catchIf(
  (error) => error instanceof PluginsNotLoadedError,
  (error) =>
    Effect.sync(() => {
      process.stderr.write(error.message + EOL)
      process.exitCode = 1
    }),
)

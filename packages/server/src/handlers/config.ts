import { Config } from "@opencode/core/config"
import { ShellSelect } from "@opencode/core/shell/select"
import { ssoHideAgents } from "@opencode/core/thape-sso"
import { GlobalConfig } from "@opencode/protocol/groups/config"
import { Info } from "@opencode/schema/config"
import { InvalidRequestError } from "@opencode/protocol/errors"
import { Effect, Schema } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const ConfigHandler = HttpApiBuilder.group(Api, "server.config", (handlers) =>
  handlers
    .handle("config.get", () => Config.Service.use((config) => config.entries()))
    .handle(
      "config.update",
      Effect.fnUntraced(function* (ctx) {
        const config = yield* Config.Service
        if (!config.update) return yield* Effect.die(new Error("Config updates are unavailable"))
        return yield* config
          .update(ctx.payload, ctx.query.target)
          .pipe(Effect.mapError(() => new InvalidRequestError({ message: "Could not update configuration" })))
      }),
    )
    .handle(
      "config.shells",
      Effect.fnUntraced(function* () {
        const shell = yield* ShellSelect.Service
        if (!shell.list) return yield* Effect.die(new Error("Shell discovery is unavailable"))
        return yield* shell.list()
      }),
    )
    .handle(
      "config.global",
      Effect.fn(function* () {
        const config = yield* Config.Service
        const entries = yield* config.entries()
        const info = new Info(
          Object.assign({}, ...entries.flatMap((entry) => (entry.type === "document" ? [entry.info] : []))),
        )
        const encoded = yield* Schema.encodeEffect(Info)(info).pipe(Effect.orDie)
        const username = Config.latest(entries, "username")
        const clerkCode = Config.latest(entries, "clerk_code")

        const response = Object.fromEntries(
          Object.entries({
            ...encoded,
            model:
              typeof encoded.model === "string"
                ? encoded.model
                : encoded.model && `${encoded.model.providerID}/${encoded.model.model}`,
            plugin: encoded.plugins?.map((plugin) =>
              typeof plugin === "string" ? plugin : [plugin.package, plugin.options ?? {}],
            ),
            username,
            clerk_code: clerkCode,
            hide_agents: ssoHideAgents(),
          }).filter((entry) => entry[1] !== undefined),
        )
        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GlobalConfig))(JSON.stringify(response)).pipe(
          Effect.orDie,
        )
      }),
    ),
)

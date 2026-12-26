import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { desktopEndpoint } from "../../../services/server-connection"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.unset,
  Effect.fn("cli.service.unset")(function* (input) {
    if (input.key === "remote" && Option.isNone(input.name)) {
      const desktop = yield* desktopEndpoint()
      if (desktop) {
        yield* desktop.remote("DELETE")
        return
      }
    }
    yield* ServiceConfig.unset(input.key, Option.getOrUndefined(input.name))
  }),
)

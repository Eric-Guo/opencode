import { EOL } from "os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { desktopEndpoint } from "../../../services/server-connection"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.get,
  Effect.fn("cli.service.get")(function* (input) {
    if (Option.getOrUndefined(input.key) === "remote" && Option.isNone(input.name)) {
      const desktop = yield* desktopEndpoint()
      if (desktop) {
        process.stdout.write(String(yield* desktop.remote("GET")) + EOL)
        return
      }
    }
    process.stdout.write(
      (yield* ServiceConfig.get(Option.getOrUndefined(input.key), Option.getOrUndefined(input.name))) + EOL,
    )
  }),
)

import { EOL } from "os"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { desktopEndpoint } from "../../../services/server-connection"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.start,
  Effect.fn("cli.service.start")(function* () {
    const desktop = yield* desktopEndpoint()
    if (desktop) {
      process.stdout.write(desktop.desktopURL + EOL)
      return
    }
    const transport = yield* Service.ensure(yield* ServiceConfig.options({ checkVersion: true }))
    process.stdout.write(transport.url + EOL)
  }),
)

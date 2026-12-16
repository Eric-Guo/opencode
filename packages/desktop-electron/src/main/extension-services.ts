import { Effect } from "effect"
import type { DesktopExtensionServices } from "../extension"
import { ApplicationLifecycle } from "./lifecycle"
import { DesktopProxy } from "./network"
import { BackgroundService } from "./service/background-service"

/** Both extension hooks resolve the current service at call time, including after a reconnect. */
export const extensionServices = Effect.gen(function* () {
  const background = yield* BackgroundService.Service
  const proxy = yield* DesktopProxy.Service
  const lifecycle = yield* ApplicationLifecycle.Service
  const runPromise = Effect.runPromiseWith(yield* Effect.context())

  return {
    connection: () => runPromise(background.connection),
    proxy: {
      get: async () => proxy.get(),
      set: async (input) => proxy.set(input),
      restart: lifecycle.relaunch,
    },
  } satisfies DesktopExtensionServices
})

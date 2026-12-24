export * as DesktopInitialization from "./desktop-initialization"

import { app, session } from "electron"
import { Context, Effect, Layer } from "effect"
import { ensureSsoUsername } from "@opencode/thape/sso"
import { DesktopLogging } from "../native/logging"
import { configureNodeProxyFromEnv } from "../proxy"
import { DesktopProxy } from "../network"
import { marks } from "./marks"
import extension from "#desktop-main-extension"
import { preferApplicationEnvironment, prepareApplicationEnvironment, prepareDesktop } from "./environment"

export interface Interface {
  readonly version: string
}

export class Service extends Context.Service<Service, Interface>()("opencode/desktop/DesktopInitialization") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const logging = yield* DesktopLogging.Service
    const proxy = yield* DesktopProxy.Service
    yield* preferApplicationEnvironment
    yield* prepareApplicationEnvironment
    yield* Effect.try(() => configureNodeProxyFromEnv(proxy.environment())).pipe(
      Effect.catch((error) => Effect.logWarning("failed to load proxy environment", { error })),
    )
    yield* Effect.promise(() => app.whenReady())
    yield* Effect.promise(() => proxy.prepare(session.defaultSession))
    yield* Effect.forkScoped(logging.startNetwork)

    if (extension.initialize) {
      const managed = process.env.SIGMA_LITE_ROOT ? yield* Effect.promise(() => import("./employee")) : undefined
      yield* Effect.promise(() => extension.initialize!(managed ? () => managed.managedConnection().user : undefined))
    }

    if (process.env.SIGMA_LITE_ROOT === undefined) yield* Effect.promise(() => ensureSsoUsername())
    yield* prepareDesktop
    marks.init = Date.now()

    return Service.of({
      version: app.getVersion(),
    })
  }),
)

import { parseDesktopNativeBundle } from "@opencode/app/i18n/desktop-native"
import { Effect } from "effect"
import { AppRpcs } from "../../shared/ipc-rpc"
import { checkAppExists, resolveAppPath } from "../files/apps"
import { setForceFocus } from "../native/debug"
import { DesktopLogging, scoped } from "../native/logging"
import { getSmoothScrollingEnabled, setSmoothScrollingEnabled } from "../native/smooth-scrolling"
import { getSpellcheckEnabled, setSpellcheckEnabled } from "../native/spellcheck"
import { setNativeTranslations } from "../native/translations"
import { IpcPortHandoff } from "../ipc-transport"
import { ApplicationLifecycle } from "../lifecycle"
import { finishFirstLaunchOnboarding, isFirstLaunchOnboardingPending } from "../lifecycle/onboarding"
import { BackgroundService } from "../service/background-service"
import { getKeepServiceRunning, setKeepServiceRunning } from "../service/keep-running"
import { SidecarCredentials } from "../service/sidecar-credentials"
import extension from "#desktop-main-extension"
import {
  getWindowID,
  getPrimaryWebContents,
  getWindowFromWebContents,
  setBackgroundColor,
} from "../windows"
import { sender } from "./context"

export const appHandlers = AppRpcs.toLayer(
  Effect.gen(function* () {
    const handoff = yield* IpcPortHandoff
    const lifecycle = yield* ApplicationLifecycle.Service
    const background = yield* BackgroundService.Service
    const logging = yield* DesktopLogging.Service
    const services = yield* Effect.context()
    const runPromise = Effect.runPromiseWith(services)

    return AppRpcs.of({
      AppAwaitInitialization: (_args, context) =>
        Effect.gen(function* () {
          const data = yield* background.connection.pipe(Effect.map(SidecarCredentials.ready))

          return { ...data, ...extension.rendererData?.(sender(handoff, context)) }
        }),
      AppReconnectService: () => background.reconnect.pipe(Effect.map(SidecarCredentials.ready)),
      AppTakeDeepLinks: (_request, context) =>
        Effect.sync(() => {
          const contents = sender(handoff, context)
          const win = getWindowFromWebContents(contents)

          // Only the primary app renderer receives deep links, including when hosted by an extension.
          if (!win || getPrimaryWebContents(win) !== contents || !getWindowID(win)) return []

          return lifecycle.deepLinks.take()
        }),
      AppGetCybrosCurrentUser: (_args, context) =>
        promise(() => extension.request?.(sender(handoff, context), "account.current-user") ?? null),
      AppIsFirstLaunchOnboardingPending: isFirstLaunchOnboardingPending,
      AppFinishFirstLaunchOnboarding: ({ createDefaultProject }) =>
        finishFirstLaunchOnboarding(createDefaultProject).pipe(Effect.orDie),
      AppCheckAppExists: ({ appName }) => checkAppExists(appName).pipe(Effect.orDie),
      AppResolveAppPath: ({ appName }) => resolveAppPath(appName).pipe(Effect.orDie),
      AppSetBackgroundColor: ({ color }) => Effect.sync(() => setBackgroundColor(color)),
      AppGetSpellcheckEnabled: () => Effect.sync(getSpellcheckEnabled),
      AppSetSpellcheckEnabled: ({ enabled }) => Effect.sync(() => setSpellcheckEnabled(enabled)),
      AppGetSmoothScrollingEnabled: () => Effect.sync(getSmoothScrollingEnabled),
      AppSetSmoothScrollingEnabled: ({ enabled }) => Effect.sync(() => setSmoothScrollingEnabled(enabled)),
      AppGetKeepServiceRunning: () => Effect.sync(getKeepServiceRunning),
      AppSetKeepServiceRunning: ({ enabled }) => Effect.sync(() => setKeepServiceRunning(enabled)),
      AppExportDebugLogs: () => logging.exportDebug,
      AppSetForceFocus: ({ enabled }, context) => promise(() => setForceFocus(sender(handoff, context), enabled)),
      AppRecordFatalRendererError: ({ error }) =>
        scoped("renderer", Effect.logError("fatal renderer error", { ...error })),
      AppSetNativeTranslations: ({ value }, context) =>
        Effect.sync(() => {
          const contents = sender(handoff, context)
          const win = getWindowFromWebContents(contents)

          if (!win || win.isDestroyed() || getPrimaryWebContents(win) !== contents) {
            throw new Error("Invalid native translation sender")
          }

          const bundle = parseDesktopNativeBundle(value)

          if (!bundle) throw new Error("Invalid native translation bundle")

          // An installed menu rebuilds through the translation listener in `ipc.ts`.
          setNativeTranslations(bundle)
        }),
      AppRelaunch: () => Effect.sync(lifecycle.relaunch),
      AppQuit: () =>
        promise(async () => {
          if (process.env.SIGMA_LITE_ROOT !== undefined) {
            const { withdraw } = await import("../lifecycle/employee")
            withdraw(process.env.SIGMA_LITE_ROOT)
          }

          await extension.beforeQuit?.({ stopService: () => runPromise(background.stop) })
        }).pipe(
          Effect.ensuring(Effect.sync(lifecycle.quit)),
        ),
    })
  }),
)

function promise<A>(evaluate: () => A | Promise<A>) {
  return Effect.tryPromise(async () => evaluate()).pipe(Effect.orDie)
}

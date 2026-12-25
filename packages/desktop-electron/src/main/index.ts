// Imported first so its evaluation stamps the moment Electron handed control to this module.
import { marks } from "./lifecycle/marks"

// OpenSSH invokes the desktop executable directly. Handle prompts before loading
// application lifecycle code, acquiring its single-instance lock, or starting a sidecar.
if (process.env.OPENCODE_SSH_ASKPASS_PORT) {
  const { NodeServices } = await import("@effect/platform-node")
  const { Effect } = await import("effect")
  const { askpass } = await import("./ssh/askpass-client")
  process.exit(await Effect.runPromise(askpass.pipe(Effect.provide(NodeServices.layer))))
}

const { app } = await import("electron")

const { acquireApplicationLock, configureApplication } = await import("./lifecycle/configure")

const { captureLaunchLinks } = await import("./lifecycle/launch-links")

const { startSidecarProbe } = await import("./service/sidecar-probe")

const { registerStorageSnapshotHandler } = await import("./storage/snapshot")

const { createEarlyWindow, earlyWindowClosed } = await import("./windows/early")

const { rendererAssetsServed } = await import("./windows/protocol")

const { registerRendererScheme } = await import("./windows/scheme")

// This module stays small on purpose. Electron holds the ready event until the entry module has
// finished, and the first window should be on screen before the rest of the main process — a few
// hundred milliseconds of module evaluation and layers — loads. Configuration and the scheme must
// precede ready; the window is created the moment ready fires; everything else is imported after.
configureApplication()

if (acquireApplicationLock()) {
  captureLaunchLinks()
  registerRendererScheme()
  // Window first, then the bundle: starting the import before ready delays ready itself, because the
  // module graph evaluates on the same thread Chromium needs to finish initialising.
  void app.whenReady().then(async () => {
    marks.ready = Date.now()

    let dismiss: (() => void) | undefined

    if (process.env.SIGMA_LITE_ROOT !== undefined) {
      const { prepareManaged, startupFailed } = await import("./lifecycle/employee")

      const root = process.env.SIGMA_LITE_ROOT

      const ready = await prepareManaged(root).catch(async (error) => {
        try {
          await startupFailed(root, error instanceof Error ? error : undefined)
        } finally {
          app.exit(78)
        }
      })

      if (!ready) return
      dismiss = ready.dismiss
    }

    registerStorageSnapshotHandler()
    createEarlyWindow()
    dismiss?.()
    marks.window = Date.now()

    if (process.env.SIGMA_LITE_ROOT === undefined) startSidecarProbe()

    // The window's renderer is already loading. Its HTML and preloaded chunks are served from this
    // thread, so the bundle waits for that burst to be answered (or a cap) before it evaluates.

    if (!process.env.ELECTRON_RENDERER_URL && !import.meta.env.OPENCODE_DESKTOP_EXTENSION)
      await rendererAssetsServed({ quietMs: 40, capMs: 400 })
    marks.served = Date.now()

    // Closing the first window before now quit the app; loading the layers would only start work it interrupts.
    if (earlyWindowClosed()) return

    return import("./desktop")
  })
}

import { dialog } from "electron"
import { spawn, type ChildProcess } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import type { MenubarEntry } from "./menu"
import { nativeT } from "./translations"

export function createLiteMenuItem(current: () => boolean): () => MenubarEntry {
  // Keep the launcher across menu rebuilds. It owns Rune and outlives Electron.
  let launcher: ChildProcess | undefined
  const enabled = () => !launcher && current()

  function failed() {
    launcher = undefined

    if (current()) void dialog.showMessageBox({ type: "error", message: nativeT("desktop.lite.openFailed") })
  }

  return () => ({
    menu: "app",
    id: "sigma.openLite",
    after: "about",
    label: nativeT("desktop.menu.openLite"),
    enabled,
    run() {
      if (!enabled()) return

      // Execute the signed bundle's launcher directly, without Terminal or the
      // Electron environment. The supervisor performs its own grant checks.
      launcher = spawn(path.join(process.resourcesPath, "SigmaAgents Lite.command"), [], {
        detached: true,
        stdio: "ignore",
        env: { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      })
      launcher.once("error", failed)
      launcher.once("exit", (code) => {
        if (code !== 0) return failed()
        launcher = undefined
      })
      launcher.unref()
    },
  })
}

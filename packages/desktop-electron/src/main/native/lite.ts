import { dialog } from "electron"
import { execFile, spawn, type ChildProcess } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import type { MenubarEntry } from "./menu"
import { nativeT } from "./translations"

export function createLiteMenuItem(current: () => boolean): () => MenubarEntry {
  // Cover the startup interval before Rune registers with AppKit.
  let launcher: ChildProcess | undefined
  const adapter = path.join(process.resourcesPath, "sigma-lite", "sigma-mac")
  const env = { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }

  function failed() {
    if (current()) void dialog.showMessageBox({ type: "error", message: nativeT("desktop.lite.openFailed") })
  }

  function finished(code: number | null) {
    launcher = undefined

    if (code !== 0) failed()
  }

  function launch() {
    launcher = spawn(path.join(process.resourcesPath, "SigmaAgents Lite.command"), [], {
      detached: true,
      stdio: "ignore",
      env,
    })
    launcher.once("error", () => finished(null))
    launcher.once("exit", finished)
    launcher.unref()
  }

  return () => ({
    menu: "app",
    id: "sigma.openLite",
    after: "about",
    label: nativeT("desktop.menu.openLite"),
    enabled: current,
    run() {
      if (!current()) return

      // Lite can start independently or remain open across an Electron restart.
      execFile(adapter, ["focus-lite"], { env, timeout: 3000 }, (error, output) => {
        if (!current()) return

        if (error) return failed()

        if (output.trim() === "focused" || launcher) return

        if (output.trim() !== "absent") return failed()
        launch()
      })
    },
  })
}

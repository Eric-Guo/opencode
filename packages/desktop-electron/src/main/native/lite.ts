import { dialog } from "electron"
import { execFile, spawn, type ChildProcess } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import type { MenubarEntry } from "./menu"
import { nativeT } from "./translations"

export function createLiteMenuItem(current: () => boolean, root: string): () => MenubarEntry {
  // Cover the startup interval before Rune has a window to activate.
  let launcher: ChildProcess | undefined
  const windows = process.platform === "win32"
  const directory = path.join(process.resourcesPath, "sigma-lite")
  const adapter = path.join(directory, windows ? "sigma-windows.exe" : "sigma-mac")

  const env = windows
    ? {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.SystemRoot && path.join(process.env.SystemRoot, "System32"),
        HOME: homedir(),
        USERPROFILE: homedir(),
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      }
    : { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }

  function failed() {
    if (current()) void dialog.showMessageBox({ type: "error", message: nativeT("desktop.lite.openFailed") })
  }

  function finished(code: number | null) {
    launcher = undefined

    if (code !== 0) failed()
  }

  function launch() {
    // Invoke the same bundled supervisor as the Windows shortcut, without a shell or console.
    const file = windows
      ? path.join(directory, "node.exe")
      : path.join(process.resourcesPath, "SigmaAgents Lite.command")

    const args = windows ? [path.join(directory, "sigma-lite.mjs"), root] : []
    launcher = spawn(file, args, {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env,
    })
    launcher.once("error", () => finished(null))
    launcher.once("exit", finished)
    launcher.unref()
  }

  return () => ({
    menu: windows ? "help" : "app",
    id: "sigma.openLite",
    after: windows ? "logs.export" : "about",
    label: nativeT("desktop.menu.openLite"),
    enabled: current,
    run() {
      if (!current()) return

      // Lite can start independently or remain open across an Electron restart.
      execFile(adapter, ["focus-lite"], { env, timeout: 3000, windowsHide: true }, (error, output) => {
        if (!current()) return

        if (error) return failed()

        const status = output.trim()

        if (status === "focused" || (windows && status === "background") || launcher) return

        if (status !== "absent") return failed()
        launch()
      })
    },
  })
}

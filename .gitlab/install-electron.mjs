import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

const workspace = createRequire(new URL("../packages/thape-web/gui-plugins/package.json", import.meta.url))
const manifest = workspace.resolve("electron/package.json")
const directory = path.dirname(manifest)
const requireElectron = createRequire(manifest)
const { download } = requireElectron("@electron/get")
const archive = await download(requireElectron(manifest).version, {
  checksums: requireElectron("./checksums.json"),
})

// Electron's native ZIP extractor uses BMI2 instructions unavailable on Sandy Bridge runners.
execFileSync("unzip", ["-oq", archive, "-d", path.join(directory, "dist")], { stdio: "inherit" })
writeFileSync(path.join(directory, "path.txt"), "electron")

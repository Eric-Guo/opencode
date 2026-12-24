// Run on the build host after signing both executables. Never derive a
// trusted version or file path from a running service registration.
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"

process.umask(0o077)
const [output, service, rune, version, runtime, windowsAdapter, dll] = process.argv.slice(2)
if (!version) throw Error("Expected a new directory, service binary, Rune binary and CLI version")
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const binary = (file) => ({
  path: runtime ? path.relative(realpathSync(output), realpathSync(file)) : realpathSync(file),
  sha256: digest(file),
})
mkdirSync(output, { mode: 0o700 })
const windows = !!windowsAdapter
const executable = windows ? ".exe" : ""
if (windows && (!runtime || !dll)) throw Error("Missing Windows runtime or Rune library")
if (runtime) {
  copyFileSync(runtime, path.join(output, "node" + executable))
  copyFileSync(rune, path.join(output, "opencode-desktop" + executable))
  if (windows) copyFileSync(dll, path.join(output, "opencode-desktop.dll"))
}
const build = {
  version,
  service: binary(service),
  rune: binary(runtime ? path.join(output, "opencode-desktop" + executable) : rune),
  plugin: {},
}
if (runtime) {
  build.runtime = binary(path.join(output, "node" + executable))
  if (windows) build.library = binary(path.join(output, "opencode-desktop.dll"))
}
if (
  realpathSync(output) !== path.join(path.dirname(realpathSync(service)), "sigma-lite") ||
  path.basename(build.service.path) !== "opencode-cli" + executable
)
  throw Error("Stage beside the managed opencode-cli")
const adapter = path.join(output, windows ? "sigma-windows.exe" : "sigma-mac")
if (windows) copyFileSync(windowsAdapter, adapter)
else {
  execFileSync("/usr/bin/clang", [
    "-fobjc-arc",
    ...(runtime ? ["-DSIGMA_QA"] : []),
    "-framework",
    "Foundation",
    "-framework",
    "Security",
    fileURLToPath(new URL("./sigma-mac.m", import.meta.url)),
    "-o",
    adapter,
  ])
  execFileSync("/usr/bin/codesign", ["-fs", "-", adapter])
}
build.adapter = binary(adapter)
const launcher = path.join(output, "managed.mjs")
execFileSync("bun", [
  "build",
  "--target=node",
  "--outfile",
  launcher,
  fileURLToPath(new URL("../packages/desktop-electron/src/main/service/managed.ts", import.meta.url)),
])
build.launcher = binary(launcher)
copyFileSync(new URL("./sigma-lite.mjs", import.meta.url), path.join(output, "sigma-lite.mjs"))
if (runtime) build.entry = binary(path.join(output, "sigma-lite.mjs"))
mkdirSync(path.join(output, "sigma-plm/locales"), { recursive: true })
for (const file of ["init.js", "plugin.toml", "locales/en.json", "locales/zh.json"]) {
  const target = path.join(output, "sigma-plm", file)
  copyFileSync(new URL("./sigma-plm/" + file, import.meta.url), target)
  build.plugin[file] = digest(target)
}
writeFileSync(path.join(output, "lite-build.json"), JSON.stringify(build, null, 2))

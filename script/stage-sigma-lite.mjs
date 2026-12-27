// Run on the build host after signing both executables. Never derive a
// trusted version or file path from a running service registration.
import { isDeepStrictEqual } from "node:util"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { stamp, versionSlot } from "./sigma-stamp.mjs"
import { sigmaService } from "../packages/desktop-electron/src/shared/sigma.mjs"

process.umask(0o077)
const [output, service, rune, version, runtime, windowsAdapter, dll] = process.argv.slice(2)
if (output !== "--verify" && output !== "--finalize" && !version) throw Error("Expected a new directory, service binary, Rune binary and CLI version")
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const binary = (file) => ({
  path: runtime ? path.relative(realpathSync(output), realpathSync(file)) : realpathSync(file),
  sha256: digest(file),
})
const pluginFiles = ["init.js", "plugin.toml", "locales/en.json", "locales/zh.json"]
// An authorized signer can refresh the hashes after signing nested code, before
// sealing the outer app. Reconstruct fixed paths instead of trusting receipt paths.
if (output === "--verify" || output === "--finalize") {
  const stage = realpathSync(service)
  const receipt = path.join(stage, "lite-build.json")
  const saved = JSON.parse(readFileSync(receipt))
  const win = saved.target === "win32-x64"
  const suffix = win ? ".exe" : ""
  const entry = (name) => ({ path: name, sha256: digest(path.join(stage, name)) })
  const expected = {
    version: rune,
    target: win ? "win32-x64" : "darwin-arm64",
    appID: "ai.opencode.desktop",
    service: entry("../" + sigmaService(win)),
    rune: entry(win ? "opencode-desktop.exe" : "SigmaAgents Lite"),
    runtime: entry("node" + suffix),
    ...(win ? { library: entry("opencode-desktop.dll") } : {}),
    adapter: entry(win ? "sigma-windows.exe" : "sigma-mac"),
    launcher: entry("managed.mjs"),
    entry: entry("sigma-lite.mjs"),
    plugin: Object.fromEntries(pluginFiles.map((file) => [file, digest(path.join(stage, "sigma-plm", file))])),
  }
  if (saved.version !== rune || !/^0\.0\.0-dev-\d+(?:\.\d+)?$/.test(rune)) throw Error("Unexpected service version")
  if (output === "--finalize") writeFileSync(receipt, JSON.stringify(expected, null, 2))
  else if (!isDeepStrictEqual(saved, expected)) throw Error("Packaged component receipt mismatch")
  process.exit(0)
}
mkdirSync(output, { mode: 0o700 })
const windows = !!windowsAdapter
const executable = windows ? ".exe" : ""
const desktop = path.join(output, windows ? "opencode-desktop.exe" : "SigmaAgents Lite")
if (windows && (!runtime || !dll)) throw Error("Missing Windows runtime or Rune library")
if (runtime) {
  copyFileSync(runtime, path.join(output, "node" + executable))
  copyFileSync(rune, desktop)
  const library = windows ? path.join(output, "opencode-desktop.dll") : desktop
  if (windows) copyFileSync(dll, library)
  if (process.env.OPENCODE_RUNE_VERSION === versionSlot) stamp(library, version)
  if (!windows) execFileSync("/usr/bin/codesign", ["-fs", "-", desktop])
}
const build = {
  version,
  service: binary(service),
  rune: binary(runtime ? desktop : rune),
  plugin: {},
}
if (runtime) {
  build.target = windows ? "win32-x64" : "darwin-arm64"
  build.appID = "ai.opencode.desktop"
  build.runtime = binary(path.join(output, "node" + executable))
  if (windows) build.library = binary(path.join(output, "opencode-desktop.dll"))
}
if (
  realpathSync(output) !== path.join(path.dirname(realpathSync(service)), "sigma-lite") ||
  path.basename(build.service.path) !== (runtime ? sigmaService(windows) : "opencode-cli" + executable)
)
  throw Error("Stage beside the managed service")
const adapter = path.join(output, windows ? "sigma-windows.exe" : "sigma-mac")
if (windows) copyFileSync(windowsAdapter, adapter)
else {
  execFileSync("/usr/bin/clang", [
    "-fobjc-arc",
    "-framework",
    "AppKit",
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
for (const file of pluginFiles) {
  const target = path.join(output, "sigma-plm", file)
  copyFileSync(new URL("./sigma-plm/" + file, import.meta.url), target)
  build.plugin[file] = digest(target)
}
writeFileSync(path.join(output, "lite-build.json"), JSON.stringify(build, null, 2))

// Run on the build host after signing both executables. Never derive a
// trusted version or file path from a running service registration.
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"

process.umask(0o077)
const [output, service, rune, version] = process.argv.slice(2)
if (!version) throw Error("Expected a new directory, service binary, Rune binary and CLI version")
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const binary = (file) => ({ path: realpathSync(file), sha256: digest(file) })
const build = { version, service: binary(service), rune: binary(rune), plugin: {} }
mkdirSync(output, { mode: 0o700 })
if (
  realpathSync(output) !== path.join(path.dirname(build.service.path), "sigma-lite") ||
  path.basename(build.service.path) !== "opencode-cli"
)
  throw Error("Stage beside the managed opencode-cli")
const adapter = path.join(output, "sigma-mac")
execFileSync("/usr/bin/clang", [
  "-fobjc-arc",
  "-framework",
  "Foundation",
  "-framework",
  "Security",
  fileURLToPath(new URL("./sigma-mac.m", import.meta.url)),
  "-o",
  adapter,
])
execFileSync("/usr/bin/codesign", ["-fs", "-", adapter])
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
mkdirSync(path.join(output, "sigma-plm/locales"), { recursive: true })
for (const file of ["init.js", "plugin.toml", "locales/en.json", "locales/zh.json"]) {
  const target = path.join(output, "sigma-plm", file)
  copyFileSync(new URL("./sigma-plm/" + file, import.meta.url), target)
  build.plugin[file] = digest(target)
}
writeFileSync(path.join(output, "lite-build.json"), JSON.stringify(build, null, 2))

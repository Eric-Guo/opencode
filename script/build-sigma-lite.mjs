// Invoked by the Electron packer from packages/desktop, with its normal Rune environment.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { checkFeatures, featureArgs } from "./sigma-lite/selection.mjs"
import { digest, readPlan } from "./sigma-lite/evidence.mjs"

const directory = process.env.SIGMA_LITE_BUILD
const plan = readPlan(directory, process.env.OPENCODE_TARGET, process.env.OPENCODE_VERSION)
const windows = plan.target === "windows-x64"
const triple = windows ? "x86_64-pc-windows-msvc" : "aarch64-apple-darwin"
const flags = ["--locked", "--profile", "release-thin"]
const args = process.argv.slice(2)
assert.deepEqual(args, windows
  ? ["xwin", "build", ...flags, "--target", triple, "-p", "opencode-desktop-library", "-p", "opencode-desktop-thin"]
  : ["build", ...flags, "-p", "opencode-desktop", "--bin", "opencode-desktop"])
if (!windows) assert.equal(process.arch + "-" + process.platform, "arm64-darwin")
args.push(...featureArgs(plan.target, plan.variant), "--message-format=json-render-diagnostics")
console.log("cargo", ...args)
const messages = execFileSync("cargo", args, {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
  maxBuffer: 64 * 1024 * 1024,
})
const names = ["opencode_desktop", "opencode-desktop", "opencode_agent_7777_rs", "opencode-desktop-thin", "opencode_desktop_app", "session_view"]
const resolved = {}
const artifacts = {}
for (const line of messages.trim().split("\n")) {
  const item = JSON.parse(line)
  if (item.reason !== "compiler-artifact" || !names.includes(item.target.name)) continue
  const name = item.target.name
  assert.equal(item.profile.opt_level, "3", "Expected optimized " + name)
  assert(!artifacts[name], "Ambiguous artifact: " + name)
  resolved[name] = item.features
  artifacts[name] = {
    manifest: path.relative(process.cwd(), item.manifest_path),
    fresh: item.fresh,
    profile: item.profile,
    files: item.filenames.map((file) => path.relative(process.cwd(), file)),
  }
}
checkFeatures(plan.target, plan.variant, resolved)
function payload(name, file) {
  const output = path.join("target", windows ? triple : "", "release-thin", file)
  assert(artifacts[name].files.includes(output), "Not a Cargo output: " + output)
  return { path: output, sha256: digest(output) }
}
const native = windows
  ? { rune: payload("opencode-desktop-thin", "opencode-desktop-thin.exe"), library: payload("opencode_desktop_app", "opencode_desktop_app.dll") }
  : { rune: payload("opencode-desktop", "opencode-desktop") }
const proof = { ...plan, triple, args, resolved, artifacts, native }
writeFileSync(path.join(directory, "cargo.json"), JSON.stringify(proof, null, 2), { flag: "wx" })

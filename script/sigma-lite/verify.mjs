// Run after the normal fixed-path --verify. The requested selection and build
// evidence live outside the app, so a consistent opposite receipt cannot qualify.
import assert from "node:assert/strict"
import path from "node:path"
import { checkCargo, digest, read, readPlan } from "./evidence.mjs"
import { verifyPlugin } from "./plugin.mjs"

const [directory, target, version, variant, stage] = process.argv.slice(2)
const plan = readPlan(directory, target, version)
assert.equal(plan.variant, variant, "Wrong Lite selection")
const native = checkCargo(directory, plan)
const stamped = read(directory, "stamped.json")
const staged = read(directory, "staged.json")
const windows = target === "windows-x64"
assert.equal(staged.target, windows ? "win32-x64" : "darwin-arm64")
assert.equal(staged.version, version)
assert.equal(staged.service.sha256, stamped.service)
assert.equal(staged.runtime.sha256, stamped.runtime)
assert.equal(staged.entry.sha256, digest(new URL("../sigma-lite.mjs", import.meta.url)))
if (windows) {
  assert.equal(staged.rune.sha256, native.rune.sha256)
  assert.equal(staged.library.sha256, stamped.sha256)
}
verifyPlugin(path.join(stage, "sigma-plm"), variant)
for (const component of ["rune", "service", "runtime", "adapter", "launcher", "entry", ...(windows ? ["library"] : [])]) {
  const expected = staged[component]
  assert.equal(digest(path.join(stage, expected.path)), expected.sha256, "Changed Lite component: " + component)
}
console.log("Verified Lite selection", target, version, variant)

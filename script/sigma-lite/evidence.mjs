import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { checkFeatures, featureArgs } from "./selection.mjs"

export const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
export const read = (dir, file) => JSON.parse(readFileSync(path.join(dir, file)))

export function readPlan(dir, target, version) {
  const plan = read(dir, "plan.json")
  assert.equal(plan.target, target, "Wrong Lite target")
  assert.equal(plan.version, version, "Wrong Lite version")
  featureArgs(target, plan.variant)
  return plan
}

export function checkCargo(dir, plan) {
  const proof = read(dir, "cargo.json")
  for (const key of ["version", "target", "variant"]) assert.equal(proof[key], plan[key], "Wrong native " + key)
  checkFeatures(plan.target, plan.variant, proof.resolved)
  return proof.native
}

import { expect, test } from "bun:test"
import { parse, featureArgs, checkFeatures } from "./selection.mjs"

test("version is standalone and both still selects Windows then Mac", () => {
  expect(parse(["--version"])).toEqual({ targets: [], variant: "version" })
  expect(parse(["both"])).toEqual({ targets: ["windows-x64", "darwin-arm64"], variant: "ordinary" })
})

test.each([[], ["linux"], ["--lite-combined"], ["--version", "--lite-combined"], ["both", "--lite-combined=false"],
  ["darwin-arm64", "windows-x64"], ["both", "--lite-combined", "--lite-combined"], ["windows-x64", "--sigma-step1"]]
  .map((args) => [args]))("rejects invalid packaging arguments %j", (args) => {
  expect(() => parse(args)).toThrow("Usage")
})

test.each([
  ["darwin-arm64", "sigma-charts,sigma-sidebar"],
  ["windows-x64", "opencode-desktop-library/sigma-charts,opencode-desktop-library/sigma-sidebar"],
])("one selection reaches %s and omission rolls back", (target, features) => {
  for (const args of [[target], [target, "--lite-combined"], ["both", "--lite-combined"], [target]]) {
    const plan = parse(args)
    expect(plan.targets).toContain(target)
    expect(featureArgs(target, plan.variant)).toEqual(args.length === 1 ? [] : ["--features", features])
  }
  expect(() => featureArgs(target, "charts")).toThrow()
})

test("compiler evidence must include both features and the parser only for combined", () => {
  const both = ["sigma-charts", "sigma-sidebar"]
  const compiled = { opencode_desktop: both, "opencode-desktop": both, opencode_agent_7777_rs: ["charts"] }
  checkFeatures("darwin-arm64", "combined", compiled)
  expect(() => checkFeatures("darwin-arm64", "ordinary", compiled)).toThrow()
  for (const bad of [[], ["sigma-sidebar"], ["sigma-charts"], [...both, "sigma-step1"], [...both, "sigma-dev"]]) {
    expect(() => checkFeatures("darwin-arm64", "combined", { ...compiled, opencode_desktop: bad })).toThrow()
  }
  expect(() => checkFeatures("darwin-arm64", "combined", { ...compiled, opencode_agent_7777_rs: [] })).toThrow()
})

import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

const platforms = ["windows-x64", "darwin-arm64"]
const features = ["sigma-charts", "sigma-sidebar"]

export function parse(args) {
  const target = args[0]
  if (target === "--version" && args.length === 1) return { targets: [], variant: "version" }
  const flags = args.slice(1)
  const release = flags.includes("--release")
  if (
    (!platforms.includes(target) && target !== "both") ||
    (release && target !== "windows-x64") ||
    flags.some((flag) => flag !== "--lite-combined" && flag !== "--release") ||
    new Set(flags).size !== flags.length
  )
    throw Error("Usage: windows-x64 [--release] [--lite-combined], darwin-arm64|both [--lite-combined] or --version alone")
  return {
    targets: target === "both" ? platforms : [target],
    variant: flags.includes("--lite-combined") ? "combined" : "ordinary",
    ...(release ? { release } : {}),
  }
}

export function featureArgs(target, variant) {
  assert(platforms.includes(target), "Invalid Lite target")
  if (variant === "ordinary") return []
  assert.equal(variant, "combined", "Invalid Lite selection")
  const prefix = target === "windows-x64" ? "opencode-desktop-library/" : ""
  return ["--features", features.map((name) => prefix + name).join(",")]
}

export function checkFeatures(target, variant, resolved) {
  const expected = variant === "combined" ? features : []
  const check = (name, flags) => {
    assert(resolved[name], "Missing compiler artifact: " + name)
    assert.deepEqual(resolved[name].filter((f) => f.startsWith("sigma-")).sort(), flags, "Unexpected features: " + name)
  }
  check("opencode_desktop", expected)
  if (target === "windows-x64") {
    check("opencode_desktop_app", expected)
    check("opencode-desktop-thin", [])
  } else check("opencode-desktop", expected)
  assert.deepEqual(resolved.opencode_agent_7777_rs, variant === "combined" ? ["charts"] : undefined, "Unexpected 7777 parser")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const selection = parse(process.argv.slice(2))
  console.log(selection.variant, selection.release ? "release" : "dev", ...selection.targets)
}

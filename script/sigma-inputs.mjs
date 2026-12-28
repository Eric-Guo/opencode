// Run with Meeting's Solid loader so the build checks the actual renderer controller.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import path from "node:path"
import { createRecorderController } from "../packages/plm-meeting/src/session/header/recorder-control.tsx"
import { nexusService } from "../packages/nexus-ui/server/native.ts"

const root = path.resolve(import.meta.dirname, "..")
function command(cwd, program, ...args) {
  return execFileSync(program, args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trimEnd()
}

function source(directory, cargo = false) {
  const cwd = realpathSync(path.resolve(root, directory))
  const git = (...args) => command(cwd, "git", ...args)
  assert.equal(git("rev-parse", "--show-toplevel"), cwd, `Missing independent checkout: ${directory}`)
  const status = git("status", "--porcelain", "--untracked-files=all")
  // Only the private candidate may pair the unchanged gitlink with an exact,
  // separately committed packaging worktree. Check that worktree below too.
  const companion = process.env.SIGMA_LITE_COMPANION
  if (directory === "." && companion) {
    assert.equal(status, " M packages/desktop-electron", "Unexpected candidate worktree changes")
    assert.equal(git("-C", "packages/desktop-electron", "rev-parse", "HEAD"), companion)
  }
  // Cargo creates this completion marker in the resolved Git checkout.
  else assert(!status || (cargo && status === "?? .cargo-ok"), `Dirty build input: ${directory}`)
  return {
    branch: git("branch", "--show-current"),
    commit: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    clean: !status,
    status,
  }
}

const desktop = path.join(root, "packages/desktop")
const cargo = command(desktop, "rustup", "which", "cargo")
const targets = process.argv
  .slice(2)
  .flatMap((target) => [
    "--filter-platform",
    target === "windows-x64" ? "x86_64-pc-windows-msvc" : "aarch64-apple-darwin",
  ])
const metadata = JSON.parse(command(desktop, cargo, "metadata", "--locked", "--format-version=1", ...targets))
const rune = metadata.packages.find((pkg) => pkg.name === "rune")
const dependency = source(command(path.dirname(rune.manifest_path), "git", "rev-parse", "--show-toplevel"), true)
assert(rune.source.endsWith("#" + dependency.commit), "Rune checkout differs from Cargo.lock")

const features = metadata.resolve.nodes.find((node) => node.id.includes("#opencode-desktop@")).features
assert(!features.includes("sigma-dev") && !features.includes("sigma-step1"), "Expected ordinary native Lite")

const inputs = {
  opencode: source("."),
  renderer: source("packages/7777"),
  desktopTab: source("packages/desktop-tab"),
  meeting: source("packages/plm-meeting"),
  nexusUI: source("packages/nexus-ui"),
  nexusRuntime: source("packages/nexus-runtime"),
  desktop: source("packages/desktop-electron"),
  desktopBridge: source("packages/desktop-bridge"),
  web: source("packages/thape-web"),
  thapeConfig: source("resources/thape-config"),
  rune: dependency,
}

// Two renderers race for each of two captures with the same start time.
const held = new Set()
navigator.locks = {
  async request(key, options, run) {
    assert(options.ifAvailable)
    if (held.has(key)) return run(null)
    held.add(key)
    try {
      await run({ name: key })
    } finally {
      held.delete(key)
    }
  },
}
const saves = []
const transcripts = []
await Promise.all(
  ["one", "two"].flatMap((recordingID) =>
    [1, 2].map(async () => {
      const client = {
        status: async () => ({ recordingID, startedAt: 1, state: "completed" }),
        stop: async () => recordingID,
        release: async () => {},
      }
      const controller = createRecorderController(
        () => client,
        (error) => {
          throw error
        },
        () => ({
          save: async (_, file) => {
            saves.push(file)
            return file
          },
          transcribe: async (id) => transcripts.push(id),
        }),
      )
      await controller.refreshStatus()
      await controller.onChange("stop")
    }),
  ),
)
assert.equal(saves.length, 2, "Expected one save per recording")
assert.equal(new Set(saves).size, 2, "Recovered recordings collide")
assert.deepEqual(transcripts.sort(), ["one", "two"])

const endpoint = { url: "http://127.0.0.1:12345", password: null }
assert.throws(() => nexusService(endpoint))
assert.throws(() => nexusService({ ...endpoint, url: "https://example.invalid", managedRelay: true }))
assert(nexusService({ ...endpoint, managedRelay: true }))
console.log(JSON.stringify({ version: process.env.OPENCODE_VERSION, inputs, features }, null, 2))

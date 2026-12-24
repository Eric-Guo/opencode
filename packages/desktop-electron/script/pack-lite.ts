import { $ } from "bun"
import { cp, mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { NODE_VERSION } from "../../cli/script/node-version"
import { NativeArch } from "../../../script/native-arch"
import { sigmaService, sigmaVersion } from "../src/shared/sigma.mjs"

const script = path.resolve(import.meta.dir, "../../../script")

// Called after the normal desktop packer has finalized the CLI resources.
// The supervisor runs on the same pinned standalone Node as the SEA builder.
export async function packLite(resources: string, version: string, windows: boolean) {
  const workspace = path.resolve(import.meta.dir, "../../desktop")
  const target = "x86_64-pc-windows-msvc"
  const profile = path.join(workspace, "target", windows ? target : "", "release-thin")

  const runtime = path.resolve(
    import.meta.dir,
    "../../cli/.cache/node",
    "node-v" + NODE_VERSION + (windows ? "-win-x64" : "-darwin-arm64"),
  )

  if (!(await Bun.file(path.join(runtime, ".verified")).exists())) throw new Error("Missing verified Node runtime")
  const service = path.resolve(resources, sigmaService(windows))
  await rename(path.resolve(resources, windows ? "opencode-cli.exe" : "opencode-cli"), service)
  const stage = path.resolve(resources, "sigma-lite")
  const launcher = windows ? "SigmaAgents Lite.cmd" : "SigmaAgents Lite.command"
  // cargo-xwin launches rustc from PATH. Select the pinned workspace toolchain
  // before Homebrew's host-only Rust installation.
  const rustc = (await $`rustup which rustc`.cwd(workspace).text()).trim()

  const env = {
    ...process.env,
    PATH: path.dirname(rustc) + path.delimiter + process.env.PATH,
    DYLD_FALLBACK_LIBRARY_PATH: [path.resolve(path.dirname(rustc), "../lib"), process.env.DYLD_FALLBACK_LIBRARY_PATH]
      .filter(Boolean)
      .join(path.delimiter),
    OPENCODE_RUNE_VERSION: version,
    OPENCODE_RUNE_DISPLAY_VERSION: sigmaVersion,
    OPENCODE_RUNE_WINDOW_TITLE: "SigmaAgents Lite",
    OPENCODE_RUNE_SERVICE_FILE: "service-eric_dev.json",
    // The Electron updater owns this installation. Rune must not fetch a separate browser engine.
    OPENCODE_RUNE_BUILD_CHANNEL: "local",
    OPENCODE_BROWSER_ENGINE_SOURCE: "",
  }

  const cargo = (args: string[]) => $`cargo ${args}`.cwd(workspace).env(env)
  const flags = ["--locked", "--profile", "release-thin"]

  if (windows) {
    await cargo([
      "xwin",
      "build",
      ...flags,
      "--target",
      target,
      "-p",
      "opencode-desktop-library",
      "-p",
      "opencode-desktop-thin",
    ])
    const temp = await mkdtemp(path.join(tmpdir(), "sigma-windows-"))

    try {
      const adapter = path.join(temp, "sigma-windows.exe")
      await $`bash ${path.join(script, "build-sigma-windows.sh")} ${adapter}`
      await $`node ${path.join(script, "stage-sigma-lite.mjs")} ${stage} ${service} ${path.join(profile, "opencode-desktop-thin.exe")} ${version} ${path.join(runtime, "node.exe")} ${adapter} ${path.join(profile, "opencode_desktop_app.dll")}`
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  } else {
    await cargo(["build", ...flags, "-p", "opencode-desktop", "--bin", "opencode-desktop"])
    await $`node ${path.join(script, "stage-sigma-lite.mjs")} ${stage} ${service} ${path.join(profile, "opencode-desktop")} ${version} ${path.join(runtime, "bin/node")}`
  }

  await cp(path.join(runtime, "LICENSE"), path.join(stage, "NODE-LICENSE"))
  await cp(
    path.join(script, windows ? "sigma-lite.cmd" : "sigma-lite.command"),
    path.resolve(resources, windows ? ".." : ".", launcher),
  )

  const files = windows
    ? ["node.exe", "opencode-desktop.exe", "opencode-desktop.dll", "sigma-windows.exe"]
    : ["node", "SigmaAgents Lite", "sigma-mac"]

  for (const file of files) await NativeArch.verify(path.join(stage, file), windows ? "x64" : "arm64")
  await verifyLite(resources, version)
}

export async function verifyLite(resources: string, version: string) {
  await $`node ${path.join(script, "stage-sigma-lite.mjs")} --verify ${path.resolve(resources, "sigma-lite")} ${version}`
}

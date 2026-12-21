#!/usr/bin/env bun
import { $ } from "bun"
import path from "node:path"
import { verifyBundles } from "./verify-bundles"
import { buildExtension } from "./build-extension"
import { buildCliToResources, copyBuiltCliToResources, getCliResourcePath, resolveChannel } from "./utils"

// Prepare distribution assets and the development CLI before building the desktop bundle.
const dir = path.resolve(import.meta.dir, "..")

process.chdir(dir)

if (
  process.env.OPENCODE_DESKTOP_EXTENSION === undefined &&
  (await Bun.file("../desktop-tab/desktop-extension.json").exists())
) {
  process.env.OPENCODE_DESKTOP_EXTENSION = "../desktop-tab"
}

const channel = resolveChannel()

await buildExtension()

await $`bun ./script/copy-icons.ts ${channel}`

await $`bun ./script/copy-metainfo.ts ${channel}`

if (process.env.OPENCODE_CLI_DIST) await copyBuiltCliToResources(process.env.OPENCODE_CLI_DIST)

const version = channel === "dev" && !process.env.OPENCODE_CLI_DIST ? await buildCliToResources() : undefined

await $`bunx electron-vite build`.env({ ...process.env, NODE_OPTIONS: "--max-old-space-size=16384" })

await verifyBundles(path.join(dir, "out"))

if (version) {
  const { indexCliAssets } = await import("./cli-assets")
  const archive = Buffer.from(await Bun.file("../cli/dist-node/assets/app-archive.bin").arrayBuffer())
  const index = await indexCliAssets(getCliResourcePath(), archive, "out/renderer")

  await Bun.write("out/main/cli-assets.json", JSON.stringify({ ...index, version }))
}

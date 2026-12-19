#!/usr/bin/env bun
import { $ } from "bun"
import { cp, mkdir, readdir, rm, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { getConfig } from "../electron-builder.config"
import { parseCliVersion } from "../src/main/service/cli-version"
import { getCurrentCli, resolveChannel } from "./utils"

// Packages the built app (out/) for OPENCODE_TARGET into dist/desktop at the repository root, unsigned:
// macOS: the .app as a tarball. Windows: the unpacked app in app/, or with OPENCODE_DESKTOP_APP, the NSIS
// installer around that (signed) app. Linux: AppImage, deb and rpm. The release workflow signs afterwards.
const dir = path.resolve(import.meta.dir, "..")

const out = path.resolve(dir, "../../dist/desktop")

const cli = getCurrentCli()

const os =
  new Map([
    ["darwin", "mac"],
    ["win32", "win"],
  ]).get(cli.os) ?? "linux"

const app = process.env.OPENCODE_DESKTOP_APP

const flags = [`--${os}`, `--${cli.cpu}`, "--publish", "never", "--config", "electron-builder.config.ts"]

process.chdir(dir)

await rm("dist", { recursive: true, force: true })

// Keep artifacts for other platforms when packing the current target.
if (!app && os === "win") await rm(path.join(out, "app"), { recursive: true, force: true })

await mkdir(out, { recursive: true })

if (app) {
  // The installer uses the channel's icons; the rest of the app is already built and signed.
  await $`bun ./script/copy-icons.ts ${resolveChannel()}`
  // Cross-pack on macOS can leave absolute .bin shims that point into a deleted win-unpacked tree;
  // 7-Zip then exits 1 and electron-builder aborts the NSIS build.
  await removeDanglingSymlinks(app)
  await $`bunx electron-builder ${flags} --prepackaged ${app}`
  const installers = (await readdir("dist")).filter((file) => file.endsWith(".exe"))

  if (installers.length !== 1) throw new Error(`Expected one installer in dist, found ${installers.join(", ")}`)
  await cp(path.join("dist", installers[0]), path.join(out, installers[0]))
}

if (!app && os === "linux") {
  await $`bunx electron-builder ${flags}`
  const files = (await readdir("dist")).filter((file) => /\.(AppImage|deb|rpm)$/.test(file))
  await Promise.all(files.map((file) => cp(path.join("dist", file), path.join(out, file))))
}

if (!app && os === "mac") {
  await $`bunx electron-builder ${flags} --dir -c.mac.identity=null`
  const parent = path.join("dist", cli.cpu === "arm64" ? "mac-arm64" : "mac")
  const bundles = (await readdir(parent)).filter((file) => file.endsWith(".app"))

  if (bundles.length !== 1) throw new Error(`Expected one .app bundle in ${parent}, found ${bundles.join(", ")}`)
  const resources = path.join(parent, bundles[0], "Contents", "Resources")
  await writeUpdateConfig(resources)

  if (
    resolveChannel() === "dev" &&
    process.platform === "darwin" &&
    process.arch === cli.cpu &&
    !process.env.OPENCODE_CLI_DIST &&
    process.env.OPENCODE_DESKTOP_CLI !== "node"
  ) {
    // The server's preview version is stamped at build time and can differ from the app version.
    const version = parseCliVersion((await $`${path.join(resources, "opencode-cli")} --version`.text()).trim())
    const root = path.resolve(dir, "../cli-rs")
    const native = path.join(resources, "opencode-native")
    await $`bun run cargo build --locked --release --bin opencode-native`
      .cwd(root)
      .env({ ...process.env, OPENCODE_VERSION: version })
    await cp(path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target", "release/opencode-native"), native)
    await $`codesign --force --sign - ${native}`

    if (parseCliVersion((await $`${native} --version`.text()).trim()) !== version)
      throw new Error("Native CLI and bundled server versions differ")
    console.log(`Packaged native CLI and Node server ${version}`)
  }

  await $`tar -cf ${path.join(out, `opencode-desktop-mac-${cli.cpu}.app.tar`)} -C ${parent} ${bundles[0]}`
}

if (!app && os === "win") {
  await $`bunx electron-builder ${flags} --dir`
  const unpacked = path.join("dist", cli.cpu === "arm64" ? "win-arm64-unpacked" : "win-unpacked")
  await writeUpdateConfig(path.join(unpacked, "resources"))
  await cp(unpacked, path.join(out, "app"), { recursive: true })
}

async function removeDanglingSymlinks(root: string) {
  const entries = await readdir(root, { withFileTypes: true, recursive: true })

  await Promise.all(
    entries
      .filter((entry) => entry.isSymbolicLink())
      .map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name)

        try {
          await stat(file)
        } catch {
          await unlink(file)
        }
      }),
  )
}

// electron-builder writes resources/app-update.yml only for dmg, zip and nsis targets, not for --dir builds.
// electron-updater reads its feed from that file, so write the one those targets would: every publish option, as JSON
// scalars are valid YAML.
async function writeUpdateConfig(resources: string) {
  const name: string = (await Bun.file("package.json").json()).name

  const config = {
    ...getConfig().publish,
    updaterCacheDirName: `${name.replace(/[/\\:*?"<>|]/g, "").toLowerCase()}-updater`,
  }

  await Bun.write(
    path.join(resources, "app-update.yml"),
    Object.entries(config)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join("\n") + "\n",
  )
}

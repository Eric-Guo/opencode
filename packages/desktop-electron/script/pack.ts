#!/usr/bin/env bun
import { $ } from "bun"
import { existsSync } from "node:fs"
import { cp, mkdir, readdir, rm, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { serverVersion, verifyWindowsCli, windowsCliDir, windowsServer } from "./windows-cli"
import { packLite, verifyLite } from "./pack-lite"
import { readCliAssets } from "../src/shared/cli-assets"
import { sigmaService } from "../src/shared/sigma.mjs"
import { getConfig } from "../electron-builder.config"
import { parseCliVersion } from "../src/main/service/cli-version"
import { resolveBuildBranch } from "../../script/src/branch"
import { buildCliToResources, getCurrentCli, resolveChannel } from "./utils"

// Packages the built app (out/) for OPENCODE_TARGET into dist/desktop at the repository root:
// macOS: the .app as a tarball, or just the local bundle with --app-only.
// Windows: the unpacked app in app/, or with OPENCODE_DESKTOP_APP, the NSIS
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

const branch = resolveBuildBranch((await $`git -C ../.. branch --show-current`.quiet().nothrow().text()).trim())

const sigma =
  resolveChannel() === "dev" &&
  ["darwin-arm64", "windows-x64"].includes(cli.target) &&
  (existsSync("out/renderer/sigma-agents") ||
    process.env.OPENCODE_DESKTOP_EXTENSION === "../desktop-tab" ||
    (app && existsSync(path.join(app, "resources/sigma-lite"))))

const version = readCliAssets(path.resolve("out/main"))?.version

if (sigma) {
  if (!version || (process.env.OPENCODE_VERSION && process.env.OPENCODE_VERSION !== version))
    throw new Error("Build SigmaAgents with the matching dev CLI before packaging")
  process.env.OPENCODE_VERSION = version

  for (const name of ["7777", "plm-meeting", "nexus-ui"])
    await stat(path.resolve("out/renderer/sigma-agents", name + ".html"))

  if (app) await verifyLite(path.join(app, "resources"), version)
}

const windowsCli = os === "win" && cli.cpu === "x64" && branch === "eric_dev" && !process.env.OPENCODE_CLI_DIST

const nodeOnly = process.env.OPENCODE_DESKTOP_CLI === "node"

// A prepackaged app may already be signed. Reject incomplete inputs before deleting any prior installer.
if (app && windowsCli && !nodeOnly) {
  const resources = path.join(app, "resources")
  await verifyWindowsCli(resources, sigma ? path.join(resources, sigmaService(true)) : undefined)
}

if (!app && windowsCli && (!nodeOnly || resolveChannel() !== "dev")) {
  const server = windowsServer()
  const required = nodeOnly ? server : path.join(windowsCliDir(), "opencode-native.exe")

  if (!(await Bun.file(required).exists()))
    throw new Error("Run OPENCODE_TARGET=windows-x64 bun run build:windows-cli before pack.")

  if (resolveChannel() === "dev") await serverVersion(server)

  if (!nodeOnly) await verifyWindowsCli(windowsCliDir(), server)
}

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
  await packMacCli(resources)

  if (sigma && version) {
    await packLite(resources, version, false)
    const bundle = path.join(parent, bundles[0])

    // Keep the local app's Keychain identity stable across rebuilds. Release archives are signed separately.
    const identities = process.argv.includes("--app-only")
      ? await $`/usr/bin/security find-identity -v -p codesigning`.quiet().nothrow().text()
      : ""

    const identity = identities.match(/^\s*\d+\)\s+([\da-f]{40})\s+"Apple Development:/im)?.[1]
    console.log(`Signing SigmaAgents with ${identity ? "Apple Development" : "an ad-hoc signature"}`)
    await $`codesign --force --sign ${identity ?? "-"} ${bundle}`
    await $`codesign --verify --deep --strict ${bundle}`
    await verifyLite(resources, version)
  }

  if (!process.argv.includes("--app-only"))
    await $`tar -cf ${path.join(out, `opencode-desktop-mac-${cli.cpu}.app.tar`)} -C ${parent} ${bundles[0]}`
}

if (!app && os === "win") {
  await $`bunx electron-builder ${flags} --dir`
  const unpacked = path.join("dist", cli.cpu === "arm64" ? "win-arm64-unpacked" : "win-unpacked")
  const resources = path.resolve(unpacked, "resources")
  await writeUpdateConfig(resources)

  if (windowsCli) {
    if (resolveChannel() !== "dev") await cp(windowsServer(), path.join(resources, "opencode-cli.exe"))

    if (!nodeOnly)
      await cp(path.join(windowsCliDir(), "opencode-native.exe"), path.join(resources, "opencode-native.exe"))
  }

  if (sigma && version) await packLite(resources, version, true)
  await cp(unpacked, path.join(out, "app"), { recursive: true })
}

async function packMacCli(resources: string) {
  if (process.env.OPENCODE_CLI_DIST || process.platform !== cli.os || process.arch !== cli.cpu) return
  const channel = resolveChannel()

  if (branch !== "eric_dev" && channel !== "dev") return
  const server = path.join(resources, "opencode-cli")

  if (channel !== "dev") await buildCliToResources(server)

  if (nodeOnly) return

  const root = path.resolve(dir, "../cli-rs")
  const version = parseCliVersion((await $`${server} --version`.text()).trim())
  const native = path.join(resources, "opencode-native")
  await $`bun run cargo build --locked --release --bin opencode-native`.cwd(root).env({
    ...process.env,
    OPENCODE_VERSION: version,
    OPENCODE_NATIVE_COMMIT: process.env.OPENCODE_NATIVE_COMMIT || (await $`git -C ../.. rev-parse HEAD`.text()).trim(),
  })
  await cp(path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target", "release", "opencode-native"), native)
  await $`codesign --force --sign - ${native}`

  if (parseCliVersion((await $`${native} --version`.text()).trim()) !== version)
    throw new Error("Native CLI and bundled server versions differ")
  console.log(`Packaged native CLI and Node server ${version}`)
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

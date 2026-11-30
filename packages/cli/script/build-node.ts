#!/usr/bin/env bun

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { build } from "vite"
import { Script } from "@opencode/script"
import { embed } from "@opencode/script/highlights"
import pkg from "../package.json"
import { collectNodeAssets, copyNodeAssets, hashNodeAssets, seaAssetMap } from "./node-assets"
import { appArchiveAsset, mainConfig, nodePrelude } from "../vite.node.config"
import { sidecarConfig } from "../vite.sidecar.config"
import { nodeExecArgv, nodeTarget, type NodeTarget } from "../src/node/target"
import { buildAppArchive } from "./app-assets"
import { verifyArtifact } from "./verify-artifact"
import { NativeArch } from "../../../script/native-arch"
import { bundledModelsSnapshotText } from "../../core/script/models-snapshot"
import { collectFiles } from "./files"
import { ssoKey } from "./sso-key"

const NODE_VERSION = "26.13.1"
const dir = path.resolve(import.meta.dirname, "..")
const outdir = path.resolve(
  dir,
  process.argv.find((arg) => arg.startsWith("--outdir="))?.slice("--outdir=".length) ?? "dist/node",
)
if (outdir === dir) throw new Error("--outdir must not be the package directory")
if (outdir === path.join(dir, "dist-node")) {
  throw new Error("--outdir must not be dist-node because it contains temporary files")
}
const sidecarOnly = process.argv.includes("--sidecar-only")
const bundleOnly = process.argv.includes("--bundle-only") || sidecarOnly
const single = process.argv.includes("--single")
const skipInstall = process.argv.includes("--skip-install")
const appArchiveOnly = process.argv.includes("--app-archive-only")
const sigmaKey = appArchiveOnly ? undefined : ssoKey()
const highlights = Script.preview ? undefined : embed(process.env.OPENCODE_RELEASE_NOTES)
const requestedArchive = process.env.OPENCODE_APP_ARCHIVE
const archivePath = requestedArchive ? path.resolve(dir, requestedArchive) : undefined
const requested = process.env.OPENCODE_TARGET
const allTargets = [
  nodeTarget("linux", "arm64"),
  nodeTarget("linux", "x64"),
  nodeTarget("darwin", "arm64"),
  nodeTarget("win32", "arm64"),
  nodeTarget("win32", "x64"),
]
const targets = requested
  ? allTargets.filter((target) => targetName(target) === requested)
  : single || bundleOnly
    ? allTargets.filter((target) => target.platform === process.platform && target.arch === process.arch)
    : allTargets

process.chdir(dir)
if (!appArchiveOnly && targets.length === 0) {
  throw new Error(`Unknown Node target: ${requested ?? `${process.platform}-${process.arch}`}`)
}
if (!skipInstall) {
  const installTargets = appArchiveOnly ? [] : targets

  // Vite needs host-native dependencies as well as the assets embedded for the selected targets.
  run(process.execPath, [
    "install",
    "--filter=@opencode/cli",
    "--filter=@opencode/app",
    ...[...new Set([process.platform, ...installTargets.map((target) => target.platform)])].map((os) => `--os=${os}`),
    ...[...new Set([process.arch, ...installTargets.map((target) => target.arch)])].map((cpu) => `--cpu=${cpu}`),
  ])
}
if (appArchiveOnly) {
  if (!archivePath) throw new Error("--app-archive-only requires OPENCODE_APP_ARCHIVE")
  await mkdir(path.dirname(archivePath), { recursive: true })
  await writeFile(archivePath, await buildAppArchive(Script.channel, Script.version))
  process.exit(0)
}
const modelsSnapshot = await bundledModelsSnapshotText()
const appArchive = archivePath
  ? await Bun.file(archivePath).bytes()
  : await buildAppArchive(Script.channel, Script.version)
if (!bundleOnly) await rm(outdir, { recursive: true, force: true })
const builder =
  !sidecarOnly &&
  (!bundleOnly || targets.some((target) => target.platform === process.platform && target.arch === process.arch))
    ? await resolveHostNode()
    : undefined

// Vite silently rewrites text imports of known asset types (.txt) to asset
// URL strings when the raw-text plugin doesn't intercept them first — the
// bundle still builds and `--help` still runs, so only content assertions
// catch it. The large models snapshot is a separate payload; prompt/tool
// descriptions should still be inlined into the JavaScript chunks.
async function assertTextImportsInlined(root: string) {
  const files = (await collectFiles(root)).filter((file) => file.endsWith(".mjs"))
  const bundle = (await Promise.all(files.map((file) => readFile(path.join(root, file), "utf8")))).join("\n")
  const markers = [
    { marker: "You are an AI agent running in OpenCode", source: "system prompt text" },
    { marker: "/assets/snapshot", source: "models-dev snapshot inlined as asset URL", forbidden: true },
    { marker: '="/assets/', source: "text import inlined as asset URL", forbidden: true },
  ]
  for (const { marker, source, forbidden } of markers) {
    const present = bundle.includes(marker)
    if (forbidden ? present : !present)
      throw new Error(`${root}: ${source} — text imports are not inlined as content (marker ${marker})`)
  }
  if (!(await Bun.file(path.join(root, "models-dev.json")).json()).zhipuai)
    throw new Error("Packaged models-dev snapshot is missing zhipuai")
}

for (const target of targets) {
  console.log(`building cli-node-${targetName(target)}`)
  const assets = await collectNodeAssets(target)
  await rm("dist-node", { recursive: true, force: true })
  const assetHash = await hashNodeAssets(assets)
  const input = {
    version: Script.version,
    channel: Script.channel,
    branch: Script.branch,
    highlights,
    modelsSnapshot,
    assetHash,
    target,
    sigmaKey,
  }
  await copyNodeAssets(assets)
  await writeFile(path.join("dist-node", "assets", appArchiveAsset), appArchive)
  if (!sidecarOnly) {
    await build(mainConfig(input))
    await assertTextImportsInlined("dist-node/assets/cli")
    // SEA's own import() only accepts builtins. A filesystem CommonJS loader
    // enters Node's normal ESM loader, including top-level await and lazy imports.
    await writeFile("dist-node/assets/cli/load.cjs", 'module.exports = import("./index.mjs")\n')
    // Include code and payloads in the cache identity, even when native assets
    // and the development version have not changed between builds.
    const packaged = await seaAssetMap()
    await writeFile(
      "dist-node/opencode.mjs",
      `${nodePrelude({
        ...input,
        assetHash: await hashNodeAssets(Object.entries(packaged).map(([key, source]) => ({ key, source }))),
      })}\nawait require(__ocPath.join(__ocAssetRoot, "cli/load.cjs"))\n`,
    )
  }
  await build(sidecarConfig(input))
  if (sidecarOnly) continue
  if (bundleOnly) {
    await verifyArtifact("dist-node/opencode.mjs")
    await verifyArtifact("dist-node/assets")
  }

  const host = target.platform === process.platform && target.arch === process.arch
  if (host && !sidecarOnly) {
    if (!builder) throw new Error("Node SEA builder is unavailable")
    run(builder, [...nodeExecArgv, "dist-node/opencode.mjs", "--version"])
    run(builder, [...nodeExecArgv, "dist-node/opencode.mjs", "--help"])
  }
  if (bundleOnly) continue

  const name = `cli-node-${targetName(target)}`
  const binary = target.platform === "win32" ? "opencode2-node.exe" : "opencode2-node"
  const output = path.join(outdir, name, "bin", binary)
  if (!builder) throw new Error("Node SEA builder is unavailable")
  await mkdir(path.dirname(output), { recursive: true })
  const config = {
    main: "dist-node/opencode.mjs",
    mainFormat: "module",
    executable: await resolveTargetNode(target, builder),
    output: path.relative(dir, output),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    execArgv: nodeExecArgv,
    execArgvExtension: "none",
    assets: await seaAssetMap(),
  }
  await writeFile("dist-node/sea.json", `${JSON.stringify(config, null, 2)}\n`)
  run(builder, ["--build-sea", "dist-node/sea.json"])
  if (target.platform !== "win32") await chmod(output, 0o755)
  await NativeArch.verify(output, target.arch)
  if (target.platform === "darwin" && process.platform === "darwin") run("codesign", ["--sign", "-", output])
  if (target.platform === "darwin" && process.platform !== "darwin") {
    console.warn(`${output} must be signed on macOS before it can run`)
  }
  await writeFile(
    path.join(outdir, name, "package.json"),
    `${JSON.stringify(
      {
        name: `@opencode/${name}`,
        version: Script.version,
        bin: { "opencode2-node": `./bin/${binary}` },
        license: pkg.license,
        repository: { type: "git", url: "git+https://github.com/anomalyco/opencode.git" },
        os: [target.platform],
        cpu: [target.arch],
      },
      null,
      2,
    )}\n`,
  )
  await verifyArtifact(path.join(outdir, name))
  if (host) await smoke(output)
}

async function resolveHostNode() {
  const candidates = [process.env.NODE_BIN, "node"].filter((item): item is string => Boolean(item))
  for (const candidate of candidates) {
    const result = spawnSync(
      candidate,
      [
        "-p",
        "JSON.stringify({version:process.versions.node,path:process.execPath,sea:process.config.variables.single_executable_application})",
      ],
      {
        encoding: "utf8",
      },
    )
    if (result.status !== 0) continue
    const info = JSON.parse(result.stdout) as { version: string; path: string; sea: boolean }
    if (info.version === NODE_VERSION && info.sea) return realpath(info.path)
  }
  return resolveTargetNode(nodeTarget(process.platform, process.arch))
}

async function resolveTargetNode(target: NodeTarget, host?: string) {
  if (host && target.platform === process.platform && target.arch === process.arch) return host
  const cache = path.resolve(dir, ".cache", "node")
  const platform = target.platform === "win32" ? "win" : target.platform
  const archiveName = `node-v${NODE_VERSION}-${platform}-${target.arch}`
  const targetDirectory = path.join(cache, archiveName)
  const executable = path.join(targetDirectory, target.platform === "win32" ? "node.exe" : "bin/node")
  if (
    (await stat(executable).then(
      () => true,
      () => false,
    )) &&
    (await stat(path.join(targetDirectory, ".verified")).then(
      () => true,
      () => false,
    ))
  )
    return realpath(executable)
  await mkdir(cache, { recursive: true })
  const extension = target.platform === "win32" ? "zip" : "tar.gz"
  const filename = `${archiveName}.${extension}`
  const archive = path.join(cache, filename)
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`
  const [response, sums] = await Promise.all([fetch(`${base}/${filename}`), fetch(`${base}/SHASUMS256.txt`)])
  if (!response.ok) throw new Error(`Failed to download Node ${NODE_VERSION}: ${response.status}`)
  if (!sums.ok) throw new Error(`Failed to download Node ${NODE_VERSION} checksums: ${sums.status}`)
  const data = new Uint8Array(await response.arrayBuffer())
  const expected = (await sums.text())
    .split("\n")
    .find((line) => line.endsWith(`  ${filename}`))
    ?.split(/\s+/)[0]
  if (!expected) throw new Error(`Missing checksum for ${filename}`)
  if (createHash("sha256").update(data).digest("hex") !== expected) throw new Error(`Checksum mismatch for ${filename}`)
  await writeFile(archive, data)
  const temporary = path.join(cache, `${archiveName}.${process.pid}.tmp`)
  await rm(temporary, { recursive: true, force: true })
  await mkdir(temporary)
  if (target.platform !== "win32") run("tar", ["-xzf", archive, "-C", temporary])
  if (target.platform === "win32" && process.platform === "win32") {
    run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", archive, "-C", temporary])
  }
  if (target.platform === "win32" && process.platform !== "win32") run("unzip", ["-q", archive, "-d", temporary])
  await rm(targetDirectory, { recursive: true, force: true })
  await rename(path.join(temporary, archiveName), targetDirectory)
  await writeFile(path.join(targetDirectory, ".verified"), `${expected}\n`)
  await rm(temporary, { recursive: true, force: true })
  await rm(archive, { force: true })
  return realpath(executable)
}

async function smoke(output: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-node-smoke-"))
  const executable = path.join(root, path.basename(output))
  await copyFile(output, executable)
  if (process.platform !== "win32") await chmod(executable, 0o755)
  run(executable, ["--version"], root)
  run(executable, ["--help"], root)
  await rm(root, { recursive: true, force: true })
}

function targetName(target: NodeTarget) {
  return `${target.platform === "win32" ? "windows" : target.platform}-${target.arch}`
}

function run(command: string, args: readonly string[], cwd = dir) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status ?? "unknown"}`)
}

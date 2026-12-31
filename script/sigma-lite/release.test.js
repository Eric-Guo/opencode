import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { sigmaService, sigmaVersion } from "../../packages/desktop-electron/src/shared/sigma.mjs"
import { pluginFiles } from "./plugin.mjs"

const root = path.resolve(import.meta.dir, "../..")
const env = {
  OPENCODE_TARGET: "windows-x64",
  OPENCODE_CHANNEL: "dev",
  OPENCODE_VERSION: sigmaVersion,
  SIGMA_WINDOWS_RELEASE: "1",
}
const dev = "0.0.0-dev-202612010000"

test("verify and finalize enforce the selected package identity before refreshing hashes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "receipt-"))
  const stage = path.join(dir, "sigma-lite")
  const receipt = path.join(stage, "lite-build.json")
  try {
    mkdirSync(path.join(stage, "sigma-plm/locales"), { recursive: true })
    for (const file of [
      ...pluginFiles.map((name) => "sigma-plm/" + name),
      "../" + sigmaService(true),
      "opencode-desktop.exe",
      "opencode-desktop.dll",
      "sigma-windows.exe",
      "node.exe",
      "managed.mjs",
      "sigma-lite.mjs",
    ])
      writeFileSync(path.join(stage, file), file)
    const run = (op, version, options) =>
      spawnSync("node", [path.join(root, "script/stage-sigma-lite.mjs"), op, stage, version], {
        env: { PATH: process.env.PATH, ...options },
        encoding: "utf8",
      })
    const other = sigmaVersion === "2.7.0" ? "2.7.1" : "2.7.0"
    const valid = { version: sigmaVersion, target: "win32-x64", appID: "ai.opencode.desktop" }
    writeFileSync(receipt, JSON.stringify(valid))
    expect(run("--finalize", sigmaVersion, env).status).toBe(0)
    const saved = JSON.parse(readFileSync(receipt))
    expect(run("--verify", sigmaVersion, env).status).toBe(0)
    for (const [change, version, settings] of [
      [{ version: dev }, dev, env],
      [{}, sigmaVersion, {}],
      [{}, sigmaVersion, { ...env, OPENCODE_TARGET: "darwin-arm64" }],
      [{}, sigmaVersion, { ...env, OPENCODE_CHANNEL: "latest" }],
      [{ target: "darwin-arm64" }, sigmaVersion, env],
      [{ appID: "other" }, sigmaVersion, env],
      [{ version: other }, other, env],
    ]) {
      const before = JSON.stringify({ ...saved, ...change })
      writeFileSync(receipt, before)
      for (const op of ["--verify", "--finalize"]) expect(run(op, version, settings).status).not.toBe(0)
      expect(readFileSync(receipt, "utf8")).toBe(before)
    }
    writeFileSync(receipt, JSON.stringify(saved))
    writeFileSync(path.join(stage, "opencode-desktop.dll"), "signed")
    expect(run("--verify", sigmaVersion, env).status).not.toBe(0)
    expect(run("--finalize", sigmaVersion, env).status).toBe(0)
    expect(run("--verify", sigmaVersion, env).status).toBe(0)
    writeFileSync(receipt, JSON.stringify({ ...saved, version: dev }))
    expect(run("--finalize", dev, {}).status).toBe(0)
    expect(run("--verify", dev, {}).status).toBe(0)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("only a fresh matching NSIS set becomes a versioned candidate", async () => {
  const { collect, destination } = await import("../sigma-windows-release.mjs")
  const electron = createRequire(path.join(root, "packages/desktop-electron/package.json"))
  const { buildBlockMap } = electron("app-builder-lib/out/targets/blockmap/blockmap")
  const dir = mkdtempSync(path.join(tmpdir(), "release-"))
  const dist = path.join(dir, "packages/desktop-electron/dist")
  const name = "SigmaAgents-win-x64-" + sigmaVersion + ".exe"
  const exe = path.join(dist, name)
  const map = exe + ".blockmap"
  const config = path.join(dir, "dist/desktop/app/resources/app-update.yml")
  const manifest = path.join(dist, "latest.yml")
  const started = Date.now()
  const bytes = Buffer.alloc(50000, 42)
  const sha512 = createHash("sha512").update(bytes).digest("base64")
  const file = { url: name, sha512, size: bytes.length }
  const update = { version: sigmaVersion, files: [file], path: name, sha512, releaseDate: new Date().toISOString() }
  const output = path.join(dir, "dist/desktop/release/windows-x64", sigmaVersion)
  try {
    mkdirSync(dist, { recursive: true })
    mkdirSync(path.dirname(config), { recursive: true })
    writeFileSync(
      config,
      "provider: generic\nurl: https://cybros.thape.com.cn/system/opencode/desktop/dev\nchannel: latest\n",
    )
    const product = path.join(dir, "package.json")
    writeFileSync(product, JSON.stringify({ version: dev }))
    expect(() => destination(dir, env)).toThrow("version")
    writeFileSync(product, JSON.stringify({ version: sigmaVersion }))
    for (const version of [dev, "", "1.2", "01.2.3", "v2.6.8", "2.6.8-rc.1", "2.6.8+build", "2.6.8\n", "65536.1.2"])
      expect(() => destination(dir, { ...env, OPENCODE_VERSION: version })).toThrow()
    expect(destination(dir, env)).toBe(output)
    const reject = async () => {
      await expect(collect(dir, env, started)).rejects.toThrow()
      expect(readdirSync(path.dirname(output), { recursive: true })).toEqual([])
    }
    mkdirSync(path.dirname(output), { recursive: true })
    writeFileSync(exe, bytes)
    await buildBlockMap(exe, "gzip", map)
    const blocks = readFileSync(map)
    for (const bad of [
      { version: dev },
      { path: "../" + name },
      { path: "https://example.org/" + name },
      { sha512: "bad" },
      { files: [] },
      { files: [file, file] },
      { releaseDate: "2026-02-30T00:00:00.000Z" },
      { releaseDate: "invalid" },
      { releaseDate: "2001-01-01T00:00:00.000Z" },
      ...[
        { url: "/" + name },
        { url: "../" + name },
        { url: "https://example.org/" + name },
        { size: 1 },
        { sha512: "bad" },
      ].map((change) => ({ files: [{ ...file, ...change }] })),
    ]) {
      writeFileSync(manifest, JSON.stringify({ ...update, ...bad }))
      await reject()
    }
    writeFileSync(manifest, JSON.stringify(update))
    writeFileSync(exe, Buffer.alloc(bytes.length, 13))
    await reject()
    await buildBlockMap(exe, "gzip", map)
    writeFileSync(exe, bytes)
    await reject()
    rmSync(map)
    await reject()
    symlinkSync(exe, map)
    await reject()
    rmSync(map)
    writeFileSync(map, blocks)
    copyFileSync(exe, path.join(dist, "stale.exe"))
    await reject()
    rmSync(path.join(dist, "stale.exe"))
    const original = readFileSync(config, "utf8")
    for (const value of ["generic", "latest", "/dev"]) {
      writeFileSync(config, original.replace(value, "other"))
      await reject()
    }
    writeFileSync(config, original)
    await collect(dir, env, started)
    expect(readdirSync(output).sort()).toEqual([name, name + ".blockmap", "latest.yml"].sort())
    await expect(collect(dir, env, started)).rejects.toThrow("exists")
    expect(readFileSync(path.join(output, name))).toEqual(bytes)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

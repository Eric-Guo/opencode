// Collect only the fresh final NSIS pass. Keep the pinned builder dependencies in Electron.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { windowsRelease } from "../packages/desktop-electron/src/shared/sigma.mjs"

const electron = createRequire(new URL("../packages/desktop-electron/package.json", import.meta.url))
const builder = createRequire(electron.resolve("app-builder-lib/package.json"))
const { load, JSON_SCHEMA } = builder("js-yaml")
const { buildBlockMap } = builder("./out/targets/blockmap/blockmap")

export function destination(root, env) {
  const version = windowsRelease(env)
  assert(version, "Missing Windows release selection")
  const parent = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
  assert.equal(parent.version, version, "Parent and Electron product versions differ")
  const dir = path.join(root, "dist/desktop/release/windows-x64")
  for (const name of ["dist", "dist/desktop", "dist/desktop/release", "dist/desktop/release/windows-x64"]) {
    const entry = lstatSync(path.join(root, name), { throwIfNoEntry: false })
    assert(!entry || entry.isDirectory(), "Expected a real directory: " + name)
  }
  const output = path.join(dir, version)
  assert(!lstatSync(output, { throwIfNoEntry: false }), "Release already exists: " + output)
  return output
}

function yaml(file) {
  const stat = lstatSync(file)
  assert(stat.isFile() && stat.size <= 64 * 1024, "Invalid updater metadata")
  return load(readFileSync(file, "utf8"), { schema: JSON_SCHEMA })
}

async function sha256(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

export async function collect(root, env, started, app = path.join(root, "dist/desktop/app")) {
  const output = destination(root, env)
  const version = env.OPENCODE_VERSION
  const name = "SigmaAgents-win-x64-" + version + ".exe"
  const files = [name, name + ".blockmap", "latest.yml"]
  const source = path.join(root, "packages/desktop-electron/dist")
  assert(lstatSync(source).isDirectory(), "Expected a real builder directory")
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    assert(
      entry.isFile() && (files.includes(entry.name) || entry.name === "builder-debug.yml"),
      "Unexpected NSIS output: " + entry.name,
    )
  }
  const config = yaml(path.join(app, "resources/app-update.yml"))
  assert.equal(config.provider, "generic")
  assert.equal(config.url, "https://cybros.thape.com.cn/system/opencode/desktop/dev")
  assert.equal(config.channel, "latest")

  mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(path.join(path.dirname(output), ".verify-"))
  try {
    for (const file of files) {
      const from = path.join(source, file)
      const stat = lstatSync(from)
      assert(stat.isFile() && stat.size > 0 && stat.mtimeMs >= started, "Missing or stale NSIS output: " + file)
      copyFileSync(from, path.join(stage, file))
    }
    const update = yaml(path.join(stage, "latest.yml"))
    assert.equal(update.version, version)
    assert.equal(update.path, name)
    assert(Array.isArray(update.files) && update.files.length === 1, "Expected one installer")
    const entry = update.files[0]
    assert.equal(entry.url, name)
    const date = Date.parse(update.releaseDate)
    assert(
      date >= started && date <= Date.now() && new Date(date).toISOString() === update.releaseDate,
      "Invalid or stale release date",
    )

    const installer = path.join(stage, name)
    assert.equal(entry.size, lstatSync(installer).size)
    const sha512 = createHash("sha512")
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(installer)) {
      sha512.update(chunk)
      hash.update(chunk)
    }
    const digest = sha512.digest("base64")
    assert.equal(entry.sha512, digest)
    assert.equal(update.sha512, digest)

    // The builder streams the installer. Always pass a separate output or it appends to the EXE.
    const check = path.join(stage, "regenerated.blockmap")
    await buildBlockMap(installer, "gzip", check)
    assert.equal(await sha256(installer + ".blockmap"), await sha256(check), "Installer blockmap mismatch")
    rmSync(check)
    renameSync(stage, destination(root, env))
    console.log("Verified Windows release", output, entry.size, hash.digest("hex"), digest)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(import.meta.dirname, "..")
  const [action, started, app] = process.argv.slice(2)
  if (action === "--check") destination(root, process.env)
  else if (action === "--collect" && app) await collect(root, process.env, Number(started), app)
  else throw Error("Expected --check or --collect <start-ms> <app>")
}

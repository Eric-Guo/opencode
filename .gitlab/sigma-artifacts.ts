import assert from "node:assert/strict"
import { copyFile, rename } from "node:fs/promises"
import path from "node:path"

// Keep GitLab's public download names stable without changing the updater's build ID.
export async function stage(root: string, version: string) {
  assert.match(version, /^0\.0\.0-dev-\d+(?:\.\d+)?$/)
  const dir = path.join(root, "dist/desktop")
  const built = path.join(root, "packages/desktop-electron/dist")
  const source = "SigmaAgents-win-x64-" + version + ".exe"
  const name = "SigmaAgents-win-x64.exe"
  const file = Bun.file(path.join(dir, source))
  const hash = new Bun.CryptoHasher("sha512")
  for await (const chunk of file.stream()) hash.update(chunk)
  const sha = hash.digest("base64")
  const yaml = (await Bun.file(path.join(built, "latest.yml")).text()).replaceAll(source, name)
  const update = Bun.YAML.parse(yaml)
  assert(
    update && typeof update === "object" && "version" in update && update.version === version,
    "Wrong update version",
  )
  assert("path" in update && update.path === name && "sha512" in update && update.sha512 === sha, "Wrong installer")
  assert("files" in update && Array.isArray(update.files) && update.files.length === 1)
  const installer = update.files[0]
  assert(installer.url === name && installer.sha512 === sha && installer.size === file.size, "Stale update metadata")
  assert(Bun.file(path.join(built, source + ".blockmap")).size > 0, "Missing installer blockmap")
  await copyFile(path.join(built, source + ".blockmap"), path.join(dir, name + ".blockmap"))
  await copyFile(path.join(built, "builder-debug.yml"), path.join(dir, "builder-debug.yml"))
  await rename(file.name!, path.join(dir, name))
  await Bun.write(path.join(dir, "latest.yml"), yaml)
}

if (import.meta.main) await stage(path.resolve(import.meta.dir, ".."), process.env.OPENCODE_VERSION ?? "")

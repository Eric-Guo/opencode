import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { digest } from "./evidence.mjs"

export const pluginFiles = ["init.js", "plugin.toml", "locales/en.json", "locales/zh.json"]
const stock = fileURLToPath(new URL("../sigma-plm", import.meta.url))
const patch = fileURLToPath(new URL("../sigma-sidebar/workspace.patch", import.meta.url))
const original = "1552f523fc22d21dc75fd9dd319e88c20bddfc30f28dc444205655ec9e3d9535"
const workspace = "028f57cb5f9a68915e3e467619de8f7be644447d84f5ebe90a173558cf444ea4"

export function verifyPlugin(directory, variant) {
  const entries = readdirSync(directory, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => !entry.isDirectory()).map((entry) => {
    assert(entry.isFile(), "Expected regular PLM files")
    return path.relative(directory, path.join(entry.parentPath, entry.name))
  })
  assert.deepEqual(files.sort(), pluginFiles.toSorted(), "Unexpected PLM files")
  const expected = Object.fromEntries(pluginFiles.map((file) => [file, digest(path.join(stock, file))]))
  if (variant === "combined") {
    assert.equal(expected["init.js"], original, "Incompatible stock PLM")
    expected["init.js"] = workspace
  } else assert.equal(variant, "ordinary")
  const result = Object.fromEntries(pluginFiles.map((file) => [file, digest(path.join(directory, file))]))
  assert.deepEqual(result, expected, "Unexpected PLM selection")
  return result
}

export function stagePlugin(directory, variant) {
  mkdirSync(path.join(directory, "locales"), { recursive: true })
  for (const file of pluginFiles) copyFileSync(path.join(stock, file), path.join(directory, file))
  if (variant === "combined") {
    // Outside the checkout so git apply cannot resolve paths relative to the host repository.
    const cwd = mkdtempSync(path.join(tmpdir(), "sigma-plm-"))
    try {
      const file = path.join(cwd, "init.js")
      copyFileSync(path.join(directory, "init.js"), file)
      assert.equal(digest(file), original, "Incompatible stock PLM")
      execFileSync("git", ["apply", "--check", patch], { cwd })
      execFileSync("git", ["apply", patch], { cwd })
      copyFileSync(file, path.join(directory, "init.js"))
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }
  return verifyPlugin(directory, variant)
}

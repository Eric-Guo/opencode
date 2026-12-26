import { $ } from "bun"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { stage } from "../../../.gitlab/sigma-artifacts"

const root = path.resolve(import.meta.dir, "../../..")
const version = "0.0.0-dev-12345.2"

test.skipIf(process.platform === "win32")(
  "a product version in the environment cannot override the dev build ID",
  async () => {
    const manifest = await Bun.file(path.join(root, "packages/desktop-electron/package.json")).json()
    const result = await $`bash script/build-sigma-desktop.sh --version`
      .cwd(root)
      .env({ ...process.env, GITHUB_RUN_NUMBER: "12345", GITHUB_RUN_ATTEMPT: "2", OPENCODE_VERSION: manifest.version })
      .text()
    expect(result.trim()).toBe(manifest.version + " " + version)
  },
)

test("Windows update metadata matches the renamed installer and rejects a stale build", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sigma-update-"))
  const from = "SigmaAgents-win-x64-" + version + ".exe"
  const out = path.join(dir, "dist/desktop")
  const built = path.join(dir, "packages/desktop-electron/dist")
  const sha512 = createHash("sha512").update("binary").digest("base64")
  try {
    await Bun.write(path.join(out, from), "binary")
    await Bun.write(path.join(built, from + ".blockmap"), "blocks")
    await Bun.write(path.join(built, "builder-debug.yml"), "debug")
    const metadata = (id: string) =>
      Bun.write(
        path.join(built, "latest.yml"),
        `version: ${id}\nfiles:\n  - url: ${from}\n    sha512: ${sha512}\n    size: 6\npath: ${from}\nsha512: ${sha512}\n`,
      )
    await metadata("2.6.7")
    await expect(stage(dir, version)).rejects.toThrow()
    await metadata(version)
    await Bun.write(path.join(out, from), "broken")
    await expect(stage(dir, version)).rejects.toThrow()
    await Bun.write(path.join(out, from), "binary")
    await stage(dir, version)
    const name = "SigmaAgents-win-x64.exe"
    expect(Bun.YAML.parse(await Bun.file(path.join(out, "latest.yml")).text())).toEqual({
      version,
      path: name,
      sha512,
      files: [{ url: name, sha512, size: 6 }],
    })
    expect(await Bun.file(path.join(out, name + ".blockmap")).text()).toBe("blocks")
    expect(await Bun.file(path.join(out, name)).text()).toBe("binary")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

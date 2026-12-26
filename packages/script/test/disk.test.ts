import { $ } from "bun"
import { expect, test } from "bun:test"
import { mkdtemp, mkdir, realpath, rm, symlink, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { candidates, reserve, shortage } from "../src/disk"

test("a build needs headroom in addition to the reserve", () => {
  const gib = 1024 ** 3
  expect(reserve).toBe(30 * gib)
  expect(shortage(45 * gib, 20 * gib)).toBe(5 * gib)
  expect(shortage(50 * gib, 20 * gib)).toBe(0)
  expect(shortage(51 * gib, 20 * gib)).toBe(0)
})

test("only stale generated output qualifies, in cleanup order", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-disk-")))
  const turbo = ".turbo/cache/0123456789abcdef.tar.zst"
  const windows = "packages/cli-rs/target/x86_64-pc-windows-msvc/release"
  const incremental = "packages/ai-rs/target/debug/incremental"
  const tracked = "packages/cli-rs/target/debug/incremental"
  const old = new Date(Date.now() - 21 * 86400000)
  const write = async (file: string) => {
    const target = path.join(root, file)
    await Bun.write(target, "fixture")
    await utimes(target, old, old)
    await utimes(path.dirname(target), old, old)
  }
  try {
    await $`git init -q`.cwd(root)
    await write(turbo)
    await write(windows + "/test.pdb")
    await write(incremental + "/part")
    await write(tracked + "/source")
    await write("packages/nexus-ui/project.ts")
    await write(".turbo/cache/notes")
    await $`git add -f ${tracked}/source`.cwd(root)
    await write(tracked + "/source")
    const names = () => candidates(root).map((group) => group.paths[0].replaceAll("\\", "/"))
    expect(names()).toEqual([turbo, windows, incremental])
    await Bun.write(path.join(root, incremental, "recent"), "busy")
    await mkdir(path.join(root, windows, ".git"))
    await utimes(path.join(root, windows, ".git"), old, old)
    await utimes(path.join(root, windows), old, old)
    expect(names()).toEqual([turbo])
    if (process.platform === "win32") return
    await rm(path.join(root, ".turbo/cache"), { recursive: true })
    await write("outside/0123456789abcdef.tar.zst")
    await symlink(path.join(root, "outside"), path.join(root, ".turbo/cache"))
    expect(names()).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

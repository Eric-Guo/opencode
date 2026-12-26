import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readdirSync, realpathSync, statfsSync } from "node:fs"
import path from "node:path"

export const gib = 1024 ** 3
export const reserve = 30 * gib
const age = 14 * 86400000

export function free(root: string) {
  const fs = statfsSync(root)
  const available = fs.bavail * fs.bsize
  if (!Number.isSafeInteger(available) || available < 0) throw Error("Cannot determine available disk space")
  return available
}

export function shortage(available: number, peak: number) {
  return Math.max(0, reserve + peak - available)
}

const turbo = ".turbo/cache"
const windows = [
  "packages/cli-rs/target/x86_64-pc-windows-msvc/release",
  "packages/desktop/target/x86_64-pc-windows-msvc/release-thin",
]
const rust = ["packages/cli-rs/target/debug/incremental", "packages/ai-rs/target/debug/incremental"]

// Git ignores entire linked source worktrees here. Never use ignored status as a deletion rule.
export function candidates(root: string) {
  const files = execFileSync("git", ["ls-files", "-z", "--", turbo, ...windows, ...rust], { cwd: root })
  const tracked = files.toString().split("\0").filter(Boolean)
  const cache = path.join(root, turbo)
  const entries = new Map<string, string[]>()
  if (existsSync(cache) && realpathSync(cache) === cache && lstatSync(cache).isDirectory()) {
    for (const name of readdirSync(cache)) {
      const key = /^([0-9a-f]{16})(?:-(?:manifest|meta)\.json|\.tar\.zst)$/.exec(name)?.[1]
      if (!key) continue
      const group = entries.get(key) ?? []
      group.push(turbo + "/" + name)
      entries.set(key, group)
    }
  }
  const cutoff = Date.now() - age
  return [[...entries.values()], windows.map((dir) => [dir]), rust.map((dir) => [dir])].flatMap((groups) =>
    groups
      .flatMap((paths) => {
        if (paths.some((item) => tracked.some((file) => file === item || file.startsWith(item + "/")))) return []
        const latest = Math.max(
          ...paths.map((item) => {
            const file = path.join(root, item)
            if (!existsSync(file) || realpathSync(file) !== file) return Infinity
            if (item.startsWith(turbo + "/") !== lstatSync(file).isFile()) return Infinity
            return lastUse(file, cutoff)
          }),
        )
        return latest < cutoff ? [{ paths, latest }] : []
      })
      .sort((a, b) => a.latest - b.latest),
  )
}

function lastUse(file: string, cutoff: number): number {
  const stat = lstatSync(file)
  if (stat.isFile()) return Math.max(stat.mtimeMs, stat.atimeMs)
  if (!stat.isDirectory() || stat.mtimeMs >= cutoff) return Infinity
  // Reading a directory can change its access time. Only consider access times on files.
  let last = stat.mtimeMs
  for (const name of readdirSync(file)) {
    if (name === ".git") return Infinity
    last = Math.max(last, lastUse(path.join(file, name), cutoff))
    if (last >= cutoff) break
  }
  return last
}

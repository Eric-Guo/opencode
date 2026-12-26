import { execFileSync, spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, realpathSync, rmdirSync, rmSync } from "node:fs"
import path from "node:path"
import { candidates, free, gib, reserve, shortage } from "../packages/script/src/disk"

const root = realpathSync(path.resolve(import.meta.dir, ".."))
const logs = path.join(root, ".cache/disk")
// Initial allowances include scratch space. Keep the higher observed peak on later runs.
const tasks = {
  live: [2, ".", "bun", "run", "dev:live"],
  cli: [
    8,
    "packages/cli",
    "bun",
    "run",
    "build",
    "--single",
    "--skip-install",
    "--skip-web-ui",
    "--outdir=.cache/host",
  ],
  electron: [8, ".", "bun", "run", "dev:desktop-electron"],
  sigma: [8, "packages/desktop-tab", "bun", "dev"],
  desktop: [32, ".", "bun", "run", "dev:desktop"],
  native: [32, "packages/cli-rs", "bun", "run", "cargo", "build", "--locked", "--bin", "opencode-native"],
  ai: [20, "packages/ai-rs", "cargo", "build", "--locked"],
  mac: [48, ".", "bash", "script/build-sigma-desktop.sh", "darwin-arm64"],
  rehearsal: [64, ".", "bash", "script/sigma-orbstack.sh"],
  run: [32, "."],
} satisfies Record<string, [number, string, ...string[]]>

function size(bytes: number) {
  return (bytes / gib).toFixed(2) + " GiB"
}

async function main() {
  const args = process.argv.slice(2)
  const task = args.shift() ?? "report"
  if (task === "report") {
    console.log("Available", size(free(root)), "• reserve", size(reserve))
    const paths = [
      "packages/cli-rs/target",
      "packages/ai-rs/target",
      "packages/desktop/target",
      "node_modules",
      ".turbo/cache",
      "packages/cli/dist",
      "packages/cli/.cache/host",
      "packages/desktop-electron/dist",
      "dist/desktop",
    ].filter((dir) => existsSync(path.join(root, dir)))
    if (paths.length) console.log(execFileSync("du", ["-sh", ...paths], { cwd: root, encoding: "utf8" }).trimEnd())
    for (const [name, [initial]] of Object.entries(tasks)) {
      const last = Bun.file(path.join(logs, name + ".last"))
      console.log(name, (await last.exists()) ? await last.text() : "unmeasured • estimated growth " + initial + " GiB")
    }
    const stale = candidates(root)
    console.log(stale.length, "stale groups before activity checks (preview only)")
    for (const group of stale) console.log(group.paths.join(" "))
    return
  }
  if (!Object.hasOwn(tasks, task) || (task === "run" && !args.length))
    throw Error("Usage: bun run disk report | " + Object.keys(tasks).join(" | ") + " [arguments]")
  const [initial, cwd, ...command] = tasks[task as keyof typeof tasks]
  const history = Bun.file(path.join(logs, task + ".peak"))
  const previous = Number((await history.exists()) ? await history.text() : 0)
  const peak = Math.max(initial * gib, Number.isSafeInteger(previous) ? previous : 0)
  console.log(
    task,
    "• available",
    size(free(root)),
    "• expected peak growth",
    size(peak),
    previous ? "(with history)" : "(initial estimate)",
    "• reserve",
    size(reserve),
  )
  const reclaimed = shortage(free(root), peak) && reclaim(peak)
  const start = free(root)
  const missing = shortage(start, peak)
  if (missing) throw Error("Build blocked. Free another " + size(missing) + " to keep the 30 GiB reserve.")

  const time = performance.now()
  const env = { ...process.env }
  if (task === "cli") delete env.OPENCODE_TARGET
  const [program, ...flags] = [...command, ...args]
  // A dedicated process group lets us stop compiler children without touching the live service.
  const child = spawn(program, flags, { cwd: path.join(root, cwd), detached: true, stdio: "inherit", env })
  let low = start
  let stopped = false
  let deadline: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    const pid = child.pid
    if (stopped || !pid || child.exitCode !== null || child.signalCode !== null) return
    stopped = true
    process.kill(-pid, "SIGTERM")
    deadline = setTimeout(() => process.kill(-pid, "SIGKILL"), 10000)
  }
  const sample = () => {
    try {
      low = Math.min(low, free(root))
    } catch (error) {
      console.error("Disk monitoring failed", error)
      return stop()
    }
    if (low <= reserve && !stopped) {
      console.error("Stopping", task, "at the 30 GiB reserve.")
      stop()
    }
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  const timer = setInterval(sample, 500)
  const status = await new Promise<number>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code) => resolve(code ?? 1))
  }).finally(() => {
    clearInterval(timer)
    clearTimeout(deadline)
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  })
  const end = free(root)
  low = Math.min(low, end)
  const result = stopped || low <= reserve ? 1 : status
  const summary = [
    reclaimed ? "after cleanup" : (await history.exists()) ? "repeat" : "first run",
    result ? "failed" : "succeeded",
    Math.round((performance.now() - time) / 1000) + " s",
    "minimum free " + size(low),
    "peak growth " + size(start - low),
    "net growth " + size(start - end),
  ].join(" • ")
  console.log(task, summary)
  if (start - low > previous || !Number.isSafeInteger(previous)) await Bun.write(history, String(start - low))
  await Bun.write(path.join(logs, task + ".last"), summary)
  process.exitCode = result
  if (end <= reserve) reclaim(Math.max(peak, start - low))
}

function reclaim(peak: number) {
  if (process.platform !== "darwin") throw Error("Automatic cleanup is only enabled on macOS")
  const lock = path.join(logs, "cleaning")
  mkdirSync(path.dirname(lock), { recursive: true })
  mkdirSync(lock)
  try {
    const opened = activity()
    if (!opened) {
      console.warn("Skipping cleanup while another build is active in this checkout.")
      return
    }
    let removed = false
    for (const group of candidates(root)) {
      if (!shortage(free(root), peak)) break
      if (group.paths.some((file) => opened.some((item) => item === file || item.startsWith(file + "/")))) continue
      const before = free(root)
      for (const file of group.paths) rmSync(path.join(root, file), { recursive: true })
      const after = free(root)
      const record = { time: new Date(), removed: group.paths, before, after }
      appendFileSync(path.join(logs, "cleanup.jsonl"), JSON.stringify(record) + "\n")
      console.log("Removed", group.paths.join(" "), "• free space change", size(after - before))
      removed = true
    }
    return removed
  } finally {
    rmdirSync(lock)
  }
}

// Cargo can exit before the packer copies its files. Check the surrounding build too.
function activity() {
  const files = execFileSync("/usr/sbin/lsof", ["-nP", "-u", String(process.getuid!()), "-Fpcn"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  let pid = 0
  let builder = false
  const opened: string[] = []
  for (const field of files.split("\n")) {
    if (field[0] === "p") pid = Number(field.slice(1))
    if (field[0] === "c")
      builder = /^(bun|node|cargo|rustc|turbo|zig|electron|ninja|clang|xcodebuild)/i.test(field.slice(1))
    if (pid === process.pid || pid === process.ppid || !field.startsWith("n" + root)) continue
    const relative = path.relative(root, field.slice(1))
    if (relative.startsWith("..")) continue
    if (builder) return
    opened.push(relative)
  }
  if (!pid) throw Error("Could not verify build activity")
  return opened
}

await main()

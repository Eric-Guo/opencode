// From packages/desktop run bash ../../script/sigma-sidebar/profile.sh on macOS.
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const recent = { mode: "sessions", sidebarSort: "recent" }
const manual = { ...recent, sidebarSort: "manual" }
const tabs = { mode: "tabs", sidebarSort: "recent" }
const profile = () => mkdtempSync(path.join(tmpdir(), "sidebar-"))
const data = (home) => path.join(home, "profile/data/rune-opencode")
const database = (home) => path.join(data(home), "opencode.sqlite")

function saved(home) {
  using db = new Database(database(home), { readonly: true })
  return db.query("SELECT key,value,updated_at FROM state WHERE name='opencode.global.dat' AND key IN ('settings.v3','rune.settings') ORDER BY key").all()
}

function launch(home, probe, args, managed, binary) {
  const env = { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: home, RUNE_DIRS_ROOT: path.join(home, "profile"),
    PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TZ: "UTC" }
  if (managed) Object.assign(env, { OPENCODE_SUPERVISED: "3", OPENCODE_STARTUP_MS: "24000" })
  return Bun.spawn(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)",
    binary, "--server", "http://127.0.0.1:1", "--no-local-server", "--read-only", "--probe", probe, ...args],
    { env, cwd: home, stdin: "pipe", stdout: "pipe", stderr: "inherit" })
}

// The final receipt can share a read with the probe's JSON output.
async function exchange(child, replies) {
  try {
    const chunks = []
    let line = ""
    for await (const chunk of child.stdout) {
      let start = 0
      while (replies.length && start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const next = end < 0 ? chunk.length : end + 1
        expect(line.length + next - start).toBeLessThanOrEqual(13)
        line += Buffer.from(chunk.subarray(start, next)).toString("latin1")
        start = next
        if (end < 0) break
        const [expected, reply] = replies.shift()
        expect(line.replace(/\r?\n$/, "")).toBe(expected)
        line = ""
        if (reply === null) child.stdin.end()
        if (reply) {
          expect(start).toBe(chunk.length)
          child.stdin.write(reply + "\n")
          await child.stdin.flush()
        }
      }
      if (start < chunk.length) chunks.push(chunk.subarray(start))
    }
    expect(replies).toHaveLength(0)
    return Buffer.concat(chunks).toString()
  } finally {
    child.stdin.end()
  }
}

async function boot(home, probe = "read", args = [], managed = true, binary = process.env.PROBE) {
  const child = launch(home, probe, args, managed, binary)
  const output = await exchange(child, managed ? [
    ["ready-v3", '"合成用户"'],
    ["prepared-v3", "open-v3"],
    ["attached-v3"],
  ] : [])
  expect(await child.exited).toBe(0)
  const result = JSON.parse(output.trim().split("\n").at(-1))
  expect(result.supervised).toBe(managed)
  console.log(probe, JSON.stringify(result))
  return result
}

test.each(["EOF", "stop", '"duplicate"'])("prepared Rune leaves the profile untouched on %s", async (reply) => {
  const home = profile()
  const child = launch(home, "read", [], true, process.env.PROBE)
  const output = await exchange(child, [["ready-v3", '"合成用户"'], ["prepared-v3", reply === "EOF" ? null : reply]])
  expect(await child.exited).toBe(78)
  expect(output).toBe("")
  expect(existsSync(path.join(home, "profile"))).toBe(false)
})

function check(result, nav) {
  expect(result.mode).toBe(nav.mode)
  expect(result.sort).toBe(nav.sidebarSort)
}

test("wide first frame lists an older report outside the open tabs and Search opens", async () => {
  const frame = process.env.FRAME ? ["--capture", process.env.FRAME] : []
  const first = await boot(profile(), "wide", frame)
  check(first, recent)
  expect(first.open).toBe(true)
  expect(first.rows.slice(0, 3).map(([key]) => key)).toEqual(["nav-search", "nav-new", "nav-home"])
  expect(first.rows.map(([, label]) => label)).toEqual(["搜索", "新建会话", "主页", "设计任务书", "11 月设计进度周报"])
  expect(first.search).toBe(true)
})

test("Manual does not list the older unopened report", async () => {
  const home = profile()
  await boot(home, "manual")
  const next = await boot(home, "wide")
  check(next, manual)
  expect(next.rows.map(([, label]) => label)).toEqual(["设计任务书"])
})

test("narrow launch uses the drawer, widening reveals Recent", async () => {
  const first = await boot(profile(), "narrow")
  expect(first.narrow && first.drawer && first.wideOpen).toBe(true)
  check(first, recent)
  expect(first.search).toBe(true)
})

test("immediate quit, second window, appearance-only edit and restart", async () => {
  const home = profile()
  const first = await boot(home)
  const initial = saved(home)
  const again = await boot(home, "second")
  expect(saved(home)).toEqual(initial)
  await boot(home, "appearance")
  const edited = await boot(home)
  expect(again.second).toBe(true)
  expect(again.packet).toBe("Raw")
  expect(edited.scheme).toBe("Dark")
  for (const result of [first, again, edited]) check(result, recent)
  expect(initial).toHaveLength(1)
  expect(JSON.parse(initial[0].value)).toEqual({ navigation: recent })
})

test("a choice made before storage joins reaches the next window and restart", async () => {
  const home = profile()
  const first = await boot(home, "pending")
  expect(first).toMatchObject({ pending: true, peer: true, after: "manual" })
  check(first, recent)
  check(await boot(home), manual)
})

test("a deliberate collapse survives the drawer and resize", async () => {
  const home = profile()
  await boot(home, "collapse")
  const next = await boot(home, "narrow")
  expect(next).toMatchObject({ narrow: true, drawer: true, open: false, wideOpen: false, width: 337, rows: [] })
  check(next, recent)
})

test("Tabs and Manual persist, as do width and collapse", async () => {
  const home = profile()
  await boot(home, "tabs")
  check(await boot(home), tabs)
  await boot(home, "manual")
  check(await boot(home, "collapse"), manual)
  const restored = await boot(home, "second")
  check(restored, manual)
  expect(restored).toMatchObject({ open: false, width: 337, second: true })
})

test("explicit layouts are temporary", async () => {
  const home = profile()
  check(await boot(home, "appearance", ["--tab-layout", "vertical"]), manual)
  check(await boot(home, "read", ["--tab-layout", "horizontal"]), tabs)
  check(await boot(home), recent)
})

test("unsupervised and preexisting empty roots retain Tabs", async () => {
  const home = profile()
  check(await boot(home, "read", [], false), tabs)
  check(await boot(home), tabs)
  expect(saved(home)).toEqual([])
  const empty = profile()
  mkdirSync(path.join(empty, "profile"))
  check(await boot(empty), tabs)
  expect(saved(empty)).toEqual([])
})

for (const [name, value, expected] of [
  ["Tabs", { navigation: tabs }, tabs],
  ["Recent", { navigation: recent }, recent],
  ["Manual", { navigation: manual }, manual],
  ["absent", { general: { releaseNotes: false } }, tabs],
  ["side tabs", { navigation: { mode: "tabs", tabPosition: "side" } }, manual],
  ["vertical", { appearance: { tabLayout: "vertical" } }, manual],
  ["disabled", { navigation: { enabled: false, mode: "sessions" } }, tabs],
]) {
  test("existing " + name, async () => {
    const home = profile()
    mkdirSync(data(home), { recursive: true })
    writeFileSync(path.join(data(home), "opencode.global.dat"), JSON.stringify({ "settings.v3": value }))
    check(await boot(home), expected)
    const before = saved(home)
    expect(before).toHaveLength(1)
    expect(JSON.parse(before[0].value)).toEqual(value)
    check(await boot(home), expected)
    expect(saved(home)).toEqual(before)
  })
}

test("Desktop import with no navigation retains Tabs", async () => {
  const home = profile()
  const folder = path.join(home, "profile/config/ai.opencode.desktop.dev")
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, "opencode.global.dat"), JSON.stringify({ "settings.v3": { general: { showCustomAgents: false } } }))
  check(await boot(home), tabs)
  const imported = saved(home)
  expect(imported).toHaveLength(1)
  // Desktop's own import normalizes this case to top Tabs.
  expect(JSON.parse(imported[0].value).navigation).toEqual({ mode: "tabs", tabPosition: "top" })
  check(await boot(home), tabs)
  expect(saved(home)).toEqual(imported)
})

test("ordinary Lite, stock Rune and a later combined launch", async () => {
  const ordinary = process.env.ORDINARY
  expect(ordinary).toBeTruthy()
  const home = profile()
  check(await boot(profile(), "read", [], false, ordinary), tabs)
  check(await boot(home, "read", [], true, ordinary), tabs)
  check(await boot(home), tabs)
  expect(saved(home)).toEqual([])
})

test("ordinary honors combined preferences and later changes", async () => {
  const ordinary = process.env.ORDINARY
  const fresh = profile()
  await boot(fresh)
  check(await boot(fresh, "manual", [], true, ordinary), recent)
  check(await boot(fresh), manual)
})

test("held checkpoint cannot overwrite a later preference", async () => {
  const home = profile()
  await boot(home, "manual")
  {
    using db = new Database(database(home))
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA wal_autocheckpoint=0; BEGIN EXCLUSIVE")
    db.run("UPDATE state SET value=? WHERE key='settings.v3'", [JSON.stringify({ navigation: tabs })])
    db.exec("PRAGMA application_id=75; COMMIT")
    const held = await boot(home)
    expect(held.packet).toBe("Checkpoint")
    check(held, manual)
  }
  check(await boot(home), tabs)
})

test("failed Desktop seed retries and the recovered preference wins", async () => {
  const home = profile()
  const folder = path.join(home, "profile/config/ai.opencode.desktop.dev")
  mkdirSync(folder, { recursive: true })
  const source = path.join(folder, "drafts.sqlite")
  writeFileSync(source, "invalid".repeat(100))
  const failed = await boot(home, "second")
  expect(failed.deferred).toBe(true)
  expect(saved(home)).toEqual([])
  renameSync(source, source + ".bad")
  writeFileSync(path.join(folder, "default.dat"), JSON.stringify({ "settings.v3": { navigation: manual } }))
  check(await boot(home), manual)
})

test("damaged, unavailable and read-only storage are not first use", async () => {
  const damaged = profile()
  mkdirSync(data(damaged), { recursive: true })
  writeFileSync(database(damaged), "invalid".repeat(100))
  check(await boot(damaged), tabs)
  expect(saved(damaged)).toEqual([])
  const unavailable = profile()
  writeFileSync(path.join(unavailable, "profile"), "unavailable")
  check(await boot(unavailable), tabs)
  const locked = profile()
  mkdirSync(data(locked), { recursive: true })
  chmodSync(data(locked), 0o500)
  const readonly = await boot(locked)
  check(readonly, tabs)
  expect(readonly.packet).toBe("Empty")
  expect(await Bun.file(database(locked)).exists()).toBe(false)
})

test("legacy Rune settings, pins, draft and unrelated fields survive", async () => {
  const home = profile()
  mkdirSync(data(home), { recursive: true })
  const pins = { items: [{ type: "session", server: "sidecar", sessionId: "ses_old" }], collapsed: [] }
  const v3 = { general: { releaseNotes: false } }
  writeFileSync(path.join(data(home), "settings.json"), JSON.stringify({ newNavigation: manual }))
  writeFileSync(path.join(data(home), "opencode.global.dat"), JSON.stringify({ "navigation.pins": pins, "settings.v3": v3 }))
  check(await boot(home), manual)
  const key = "opencode.window.two.dat:draft:sidecar\n/session/ses_old"
  {
    using db = new Database(database(home))
    db.run("INSERT INTO document(key,value) VALUES (?,?)", [key, JSON.stringify("草稿")])
  }
  await boot(home, "appearance")
  check(await boot(home, "second"), manual)
  using db = new Database(database(home), { readonly: true })
  expect(db.query("SELECT value FROM document WHERE key=?").get(key).value).toBe(JSON.stringify("草稿"))
  const read = (name) => JSON.parse(db.query("SELECT value FROM state WHERE key=?").get(name).value)
  expect(read("navigation.pins")).toEqual(pins)
  expect(read("settings.v3").general.releaseNotes).toBe(false)
})

import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Apply the same opt-in diff that a local review stages. Never patch the packaged plugin.
async function source() {
  const dir = await mkdtemp(join(tmpdir(), "sidebar-"))
  try {
    const file = Bun.file(join(dir, "init.js"))
    await Bun.write(file, Bun.file(join(import.meta.dir, "../sigma-plm/init.js")))
    const result = Bun.spawnSync(["git", "apply", join(import.meta.dir, "workspace.patch")], { cwd: dir })
    if (!result.success) throw new Error(result.stderr.toString())
    return await file.text()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
const code = await source()
const project = (name, id = 1) => ({
  id: "p",
  time: { updated: id },
  myTodo: { project_id: id, work_package_id: id, project_name: name },
})

function windowScope() {
  const slots = new Map()
  const commands = new Map()
  const pending = []
  const route = { server: "sidecar", kind: "session", directory: "/fixture", sessionId: "s" }
  const session = { projectId: "p", agent: "7777" }
  const signal = () => ({
    Connect(fn) {
      this.fire = fn
    },
    Fire() {},
    Version() {
      return 1
    },
  })
  const app = { Route: () => route, RouteChanged: signal() }
  const server = {
    Connected: signal(),
    OnEvent: signal,
    Invalidate() {},
    EncodeUri: encodeURIComponent,
    RequestAsync(method, path, body, options) {
      return new Promise((resolve) => pending.push({ method, path, body, options, resolve }))
    },
  }
  const ctx = {
    services: {
      App: app,
      Server: server,
      Sessions: { Get: () => session, RoutedChanged: signal() },
      Tabs: { List: () => [{ active: true, id: route.sessionId }], Changed: signal() },
      I18n: { T: (key, args) => args?.name || key },
      Toast: { Show() {} },
      Dialog: { SelectAsync: async () => "2" },
    },
    AddSlot: (slot) => slots.set(slot.at, slot.render),
    AddCommand: (cmd) => commands.set(cmd.id, cmd.run),
    CreateSignal: signal,
    FocusChanged: signal(),
    Disposing: signal(),
  }
  const ui = {
    text: (text, props) => ({ text, ...props }),
    row: (props, children) => ({ ...props, children }),
    col: (props, children) => ({ ...props, children }),
    button: (props) => props,
  }
  const plugin = { defineWindow: (fn) => fn(ctx) }
  runInNewContext(code, {
    module: {},
    require: (name) => (name === "@opencode/ui" ? ui : plugin),
    task: { defer: queueMicrotask },
  })
  return {
    route,
    session,
    ctx,
    server,
    commands,
    pending,
    slots,
    render: () => JSON.stringify([...slots.values()].map((fn) => fn({}))),
    move: async (change) => {
      Object.assign(route, change)
      app.RouteChanged.fire()
      await tick()
    },
    async reply(json, status = 200, i = 0) {
      pending.splice(i, 1)[0].resolve({ ok: status === 200, status, json })
      await tick()
    },
  }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

test("one interactive picker, read-only workspace and routed agent", async () => {
  const a = windowScope()
  await a.reply([project("云栖里二期")])
  expect(a.slots.get("sidebar.header")?.({})).toBeTruthy()
  expect(a.render()).toContain("7777")
  const agent = a.slots.get("session.header")
  expect(agent({}, { sessionId: "s", active: true }).text).toBe("7777")
  expect(agent({}, { sessionId: "other", active: true })).toBeNull()
  expect(a.render()).toContain("云栖里二期")
  expect([...a.slots.values()].map((fn) => fn({})).filter((node) => node?.onPress)).toHaveLength(1)
  a.session.agent = undefined
  expect(a.render()).not.toContain("7777")
  await a.move({ kind: "draft", sessionId: undefined })
  await a.reply([project("新项目")])
  expect(a.render()).not.toContain("7777")
})

test("old responses, route drift, offline and disposal revoke project visibility in one window only", async () => {
  const a = windowScope()
  const b = windowScope()
  await b.reply([project("乙项目")])
  await a.move({ server: "B", sessionId: "b", directory: "/B" })
  await a.reply([project("新项目")], 200, 1)
  await a.reply([project("旧项目")])
  expect(a.render()).toContain("新项目")
  expect(a.render()).not.toContain("旧项目")
  a.route.directory = "/elsewhere"
  expect(a.render()).not.toContain("新项目")
  a.server.Connected.fire(false)
  a.ctx.Disposing.fire()
  expect(a.render()).not.toContain("新项目")
  expect(b.render()).toContain("乙项目")
  await b.move({ kind: "home" })
  expect(b.render()).not.toContain("乙项目")
})

test("denied catalog and failed refresh discard the previous selection", async () => {
  const a = windowScope()
  await a.reply([project("旧项目")])
  a.commands.get("select")()
  await a.reply([], 403)
  expect(a.render()).not.toContain("旧项目")
  a.commands.get("select")()
  await a.reply([], 503)
  expect(a.render()).not.toContain("旧项目")
})

test("picker re-reads before one conditional save and verifies the returned selection", async () => {
  const a = windowScope()
  const first = project("甲项目"),
    next = project("乙项目", 2)
  await a.reply([first])
  a.slots.get("titlebar.end")({}).onPress()
  await a.reply([first.myTodo, next.myTodo])
  await a.reply([first])
  expect(a.pending[0].method).toBe("PATCH")
  expect(a.pending[0].options.headers["x-sigma-if-updated"]).toBe("1")
  expect(a.pending[0].body.myTodo).toEqual(next.myTodo)
  await a.reply(next)
  await a.reply([next])
  expect(a.render()).toContain("乙项目")
  expect(a.pending).toHaveLength(0)
})

test("empty catalog removes the obsolete workspace and allows only a fresh read", async () => {
  const a = windowScope()
  await a.reply([project("旧项目")])
  a.commands.get("select")()
  await a.reply([])
  expect(a.render()).not.toContain("旧项目")
  a.commands.get("select")()
  expect(a.pending[0].path).toBe("/api/project?archived=true")
})

test("late catalog responses after disconnect cannot reopen a picker", async () => {
  const a = windowScope()
  await a.reply([project("旧项目")])
  a.commands.get("select")()
  expect(a.render()).not.toContain("旧项目")
  a.server.Connected.fire(false)
  await a.reply([project("乙项目", 2).myTodo])
  expect(a.render()).not.toContain("旧项目")
  expect(a.pending).toHaveLength(0)
  a.server.Connected.fire(true)
  await a.reply([project("新项目")])
  expect(a.render()).toContain("新项目")
  a.ctx.Disposing.fire()
  expect(a.render()).not.toContain("新项目")
})

test("same session ID on another server cannot reuse a pending read or save", async () => {
  const a = windowScope()
  await a.reply([project("旧项目")])
  a.commands.get("select")()
  await a.reply([project("新项目", 2).myTodo])
  await a.move({ server: "fixture:second" })
  await a.reply([project("旧项目")])
  expect(a.pending.map((p) => [p.method, p.options.server])).toEqual([["GET", "fixture:second"]])
  await a.reply([project("乙项目")])
  expect(a.render()).toContain("乙项目")
  expect(a.render()).not.toContain("旧项目")
})

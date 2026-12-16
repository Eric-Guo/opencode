// These commands discover the managed service themselves. Each invocation gets a fresh
// registration and a local HTTP server. Only delegated cases get a working TS executable.
import { expect, test } from "bun:test"
import path from "node:path"
import { command, type Side } from "./client"
import { runCli, type CliCase } from "./run"
import { DROP, type Route } from "../lib/fake-server"
import { info, register } from "../scenarios/C.8/fixture"
import { env } from "../scenarios/D.1/ts"

const base = "/api/experimental/nexus/"
const status = {
  origin: "https://nexus.test",
  model: "test/model",
  workspace: "ws",
  directory: "/work",
  state: "ready",
}
const extensions = [{ id: "example", enabled: true }]
const settings = { default_model: "test/model" }

function runBoth(
  name: string,
  owner: "native" | "delegated",
  args: string[],
  routes: Route[],
  options: Pick<CliCase, "stdin" | "signal" | "env" | "files" | "setup" | "masks" | "stderrLines" | "late"> = {},
) {
  const launch = (side: Side) => {
    const reports = process.env.PARITY_REPORT_DIR
    return runCli(
      side,
      {
        args,
        command: (client) => command(client, ["nexus", ...args]),
        setup: register,
        server: { version: false, routes: [info([]), ...routes] },
        ...options,
        env: {
          OPENCODE_CHANNEL: "local",
          ...(owner === "native" ? { OPENCODE_TS_BIN: "/nonexistent/opencode-ts" } : env),
          ...options.env,
        },
      },
      reports && path.join(reports, "nexus", name + "." + side + ".raw.json"),
    )
  }
  return Promise.all([launch("ts"), launch("rs")])
}

async function compare(...args: Parameters<typeof runBoth>) {
  const [ts, rs] = await runBoth(...args)
  expect(rs).toEqual(ts)
  return rs
}

const reads = [
  { action: "default", args: [], endpoint: "status", result: status },
  { action: "status", args: ["status"], endpoint: "status", result: status },
  { action: "account", args: ["account"], endpoint: "account", result: { role: "human", id: "member" } },
  { action: "extensions", args: ["extensions"], endpoint: "extensions", result: extensions },
  { action: "runners", args: ["runners"], endpoint: "runners", result: [{ id: "local", label: "Local" }] },
  ...["schedules", "memory", "mcp"].map((action) => ({
    action,
    args: [action, "--after", "a/b c"],
    endpoint: "catalog",
    result: { items: [{ id: "entry", name: action }], next_after: null },
  })),
]

for (const item of reads) {
  test(
    "native nexus " + item.action,
    async () => {
      const endpoint = base + item.endpoint
      const record = await compare(item.action, "native", item.args, [{ path: endpoint, json: item.result }])
      const query = item.endpoint === "catalog" ? "?after=a/b c&kind=" + item.action : ""
      expect(record).toEqual({
        exit: 0,
        stdout: JSON.stringify(item.result, null, 2) + "\n",
        stderr: "",
        requests: { reads: ["GET " + endpoint + query, "GET /api/info"], writes: [] },
      })
    },
    45_000,
  )
}

const update = { id: "example", enabled: false }
const writes = [
  {
    name: "settings",
    args: ["settings"],
    owner: "native",
    endpoint: "manage",
    payload: { action: "settings.read" },
    result: settings,
  },
  {
    name: "disconnect",
    args: ["disconnect"],
    owner: "native",
    endpoint: "disconnect",
    result: { ...status, state: "disconnected" },
  },
  {
    name: "login",
    args: ["login"],
    owner: "native",
    endpoint: "login",
    result: { url: "https://nexus.test/login" },
    stdout: "https://nexus.test/login\n",
  },
  { name: "logout", args: ["logout"], owner: "native", endpoint: "logout", stdout: "" },
  {
    name: "configure",
    args: ["configure", "--json", JSON.stringify(update)],
    owner: "delegated",
    endpoint: "extensions/configuration",
    method: "PATCH",
    payload: update,
    result: { enabled: false },
  },
  {
    name: "settings-update",
    args: ["settings", "--json", JSON.stringify(settings)],
    owner: "delegated",
    endpoint: "manage",
    payload: { action: "settings.update", patch: settings },
    result: settings,
  },
  {
    name: "manage",
    args: ["manage", "--json", '{"action":"workspace.list"}'],
    owner: "delegated",
    endpoint: "manage",
    payload: { action: "workspace.list" },
    result: [{ id: "ws" }],
  },
  {
    name: "jobs",
    args: ["jobs", "conversation", "list", "cursor", "--workspace", "ws", "--output-format=json"],
    owner: "delegated",
    endpoint: "manage",
    payload: { action: "schedule.list", workspace: "ws", conversation: "conversation", after: "cursor" },
    result: { items: [], next_after: null },
  },
  {
    name: "persona",
    args: ["persona", "set", "-"],
    owner: "delegated",
    stdin: "Test persona",
    endpoint: "manage",
    payload: { action: "persona.write", content: "Test persona" },
    result: {},
    stdout: "Persona saved.\n",
  },
] satisfies {
  name: string
  args: string[]
  owner: "native" | "delegated"
  endpoint: string
  method?: string
  payload?: object
  result?: object
  stdout?: string
  stdin?: string
}[]

for (const item of writes) {
  test(
    item.owner + " nexus " + item.name,
    async () => {
      const method = item.method ?? "POST"
      const endpoint = base + item.endpoint
      const record = await compare(
        item.name,
        item.owner,
        item.args,
        [{ method, path: endpoint, status: 200, json: item.result }],
        { stdin: item.stdin },
      )
      expect(record).toEqual({
        exit: 0,
        stdout: item.stdout ?? JSON.stringify(item.result, null, 2) + "\n",
        stderr: "",
        requests: {
          reads: ["GET /api/info"],
          writes: [method + " " + endpoint + (item.payload ? " " + JSON.stringify(item.payload) : "")],
        },
      })
    },
    45_000,
  )
}

for (const owner of ["native", "delegated"] as const) {
  test(
    owner + " nexus pair",
    async () => {
      const keys = { access_token: "fake-access", executor_access_token: "fake-executor" }
      const args = [
        "pair",
        "--url",
        status.origin,
        "--model",
        status.model,
        "--workspace",
        "ws",
        "--directory",
        "temp/../project",
      ]
      const endpoint = base + (owner === "native" ? "pair" : "manage")
      if (owner === "delegated") args.push("--api-key-stdin")
      const record = await compare(
        "pair-" + owner,
        owner,
        args,
        [
          {
            method: "POST",
            path: endpoint,
            json: { ...status, pairing: { url: "https://nexus.test/pair", code: "TEST" } },
          },
        ],
        { stdin: owner === "delegated" ? JSON.stringify(keys) : undefined },
      )
      expect(record.exit).toBe(0)
      expect(record.stdout).toBe("https://nexus.test/pair\nTEST\n")
      expect(record.stderr).toBe("")
      expect(record.requests.writes).toHaveLength(1)
      const prefix = "POST " + endpoint + " "
      expect(record.requests.writes[0].startsWith(prefix)).toBe(true)
      expect(JSON.parse(record.requests.writes[0].slice(prefix.length))).toEqual({
        origin: status.origin,
        model: status.model,
        workspace: "ws",
        directory: expect.stringMatching(/^(?:\/private)?<root>\/work\/project$/),
        ...(owner === "delegated" ? { action: "connection.import", ...keys } : {}),
      })
    },
    45_000,
  )
}

test("native nexus account preserves member denial", async () => {
  const message = "Human member access required"
  const endpoint = base + "account"
  const records = await runBoth(
    "member-denied",
    "native",
    ["account"],
    [{ path: endpoint, status: 403, json: { _tag: "ForbiddenError", message } }],
  )
  for (const record of records) {
    expect(record.exit).toBe(1)
    expect(record.stdout).toBe("")
    // C40: Effect wraps this cause in an UnknownError with a JS stack. Rust prints the cause directly.
    expect(record.stderr).toContain("ForbiddenError: " + message)
    expect(record.requests).toEqual({ reads: ["GET " + endpoint, "GET /api/info"], writes: [] })
  }
}, 45_000)

test("native nexus rejects extra arguments before connecting or delegating", async () => {
  const record = await compare("extra", "native", ["run", "hello", "extra"], [], { stderrLines: 1 })
  expect(record).toEqual({
    exit: 1,
    stdout: "",
    stderr: "Error: Unexpected positional arguments.",
    requests: { reads: [], writes: [] },
  })
}, 45_000)

test("delegated nexus acp initializes over stdio", async () => {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }
  const record = await compare("initialize", "delegated", ["acp"], [{ path: base + "status", json: status }], {
    stdin: JSON.stringify(init) + "\n",
  })
  expect(record.exit).toBe(0)
  expect(record.stderr).toBe("")
  expect(JSON.parse(record.stdout)).toMatchObject({
    id: init.id,
    result: { protocolVersion: 1, agentInfo: { name: "OpenCode Nexus" }, authMethods: [{ id: "nexus" }] },
  })
  expect(record.requests).toEqual({ reads: ["GET " + base + "status", "GET /api/info"], writes: [] })
}, 45_000)

test("delegated nexus acp refuses missing member credentials without starting login", async () => {
  const record = await compare(
    "acp",
    "delegated",
    ["acp", "--mode", "rules"],
    [
      { path: base + "status", json: status },
      {
        method: "POST",
        path: base + "manage",
        status: 400,
        json: { _tag: "InvalidRequestError", message: "Connection has no member credential" },
      },
    ],
    { env: { OPENCODE_NEXUS_ACP_AUTH: "1" } },
  )
  expect(record.exit).toBe(1)
  expect(record.stdout).toBe("")
  expect(record.stderr).toContain("NEXUS_MEMBER_TOKEN")
  expect(record.requests.writes).toEqual([
    "POST " + base + 'manage {"action":"extension.call","name":"editor.auth.credential","input":{}}',
  ])
}, 45_000)

const accepted = { type: "accepted", conversation_id: "thread-1" }
const result = {
  type: "result",
  subtype: "success",
  status: "completed",
  is_error: false,
  exit_status: 0,
  result: "hello",
}
const stream = [accepted, result].map((event) => "data: " + JSON.stringify(event) + "\n\n").join("")
const keys = [{ pattern: /"key":"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"/g, replacement: '"key":"<uuid>"' }]

for (const format of ["stream-json", "json", "text"]) {
  test(
    "delegated nexus run " + format,
    async () => {
      const args = ["run", "--output-format", format, "--runner", "local", "--timeout", "3", "--code-mode"]
      if (format === "text") args.push("-p")
      // Keep the stream open until stdout proves the first event was delivered before completion.
      const streaming = format === "stream-json"
      const record = await compare(
        "run-" + format,
        "delegated",
        args,
        [
          {
            method: "POST",
            path: base + "run",
            ...(streaming
              ? { events: [accepted] }
              : { body: stream, headers: { "content-type": "text/event-stream" } }),
          },
        ],
        {
          stdin: "input",
          masks: keys,
          late: streaming ? { after: JSON.stringify(accepted), events: [result, DROP] } : undefined,
        },
      )
      expect(record.exit).toBe(0)
      expect(record.stderr).toBe("")
      const stdout =
        format === "text"
          ? "hello"
          : format === "json"
            ? JSON.stringify(result)
            : JSON.stringify(accepted) + "\n" + JSON.stringify(result)
      expect(record.stdout).toBe(stdout + "\n")
      expect(record.requests.writes).toEqual([
        "POST " +
          base +
          "run " +
          JSON.stringify({
            key: "<uuid>",
            prompt: "input",
            runner: "local",
            attachments: [],
            code_mode: true,
            timeout_ms: 3000,
          }),
      ])
    },
    45_000,
  )
}

test("delegated nexus run uploads an attachment once before sending its ID", async () => {
  const record = await compare(
    "attachment",
    "delegated",
    ["run", "hi", "--attach", "example.txt", "--output-format", "json"],
    [
      { method: "POST", path: base + "manage", json: { public_id: "upload-1" } },
      { method: "POST", path: base + "run", body: stream, headers: { "content-type": "text/event-stream" } },
    ],
    { files: { "example.txt": "file" }, masks: keys },
  )
  expect(record.exit).toBe(0)
  expect(record.stdout).toBe(JSON.stringify(result) + "\n")
  expect(record.stderr).toBe("")
  const upload = {
    action: "extension.call",
    name: "application.upload",
    input: { name: "example.txt", mime: "text/plain;charset=utf-8", content: "ZmlsZQ==" },
  }
  expect(record.requests.writes).toEqual([
    "POST " + base + "manage " + JSON.stringify(upload),
    "POST " + base + 'run {"key":"<uuid>","prompt":"hi","attachments":["upload-1"]}',
  ])
}, 45_000)

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(
    "delegated nexus run cancels on " + signal,
    async () => {
      const record = await compare(
        "run-" + signal,
        "delegated",
        ["run", "stop"],
        [{ method: "POST", path: base + "run", events: [] }],
        { signal: { name: signal, after: base + "run" }, masks: keys },
      )
      expect(record.exit).toBe(signal === "SIGINT" ? 130 : 143)
      expect(record.requests.writes).toEqual(["POST " + base + 'run {"key":"<uuid>","prompt":"stop","attachments":[]}'])
    },
    45_000,
  )
}

test("delegated nexus web-fetch reads a local page with --raw", async () => {
  const paths: string[] = []
  await using page = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      paths.push(new URL(request.url).pathname)
      return new Response("local response", { headers: { "content-type": "text/plain" } })
    },
  })
  const record = await compare("web-fetch", "delegated", ["web-fetch", page.url.origin + "/page", "--raw"], [], {
    async setup(root) {
      // Only the isolated fixture's web reader may access the loopback page.
      await Bun.write(
        path.join(root, "home/.local/share/opencode/nexus-runtime/configuration.json"),
        JSON.stringify({
          version: 1,
          extensions: { "nexus.web-tools": { configuration: { allow_private_network: true } } },
        }),
      )
    },
  })
  expect(record.exit, record.stderr).toBe(0)
  expect(record.stdout).toBe("local response")
  expect(record.stderr).toContain("200 text/plain")
  expect(record.requests).toEqual({ reads: [], writes: [] })
  expect(paths).toEqual(["/page", "/page"])
}, 45_000)

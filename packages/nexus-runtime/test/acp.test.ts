import { expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdir } from "node:fs/promises"
import { AcpClient } from "../src/acp"
import { ClaimDeadline } from "../src/claim-control"
import { acpFixture, eventually } from "./fixture/acp"
import { acpSettings, acpEnvironment } from "../src/acp-settings"
import { builtinExtensions } from "../src/builtins"
import { Configuration } from "../src/configuration"
import { ExtensionManager } from "../src/extension-manager"

const sessionID = Schema.decodeUnknownSync(Schema.Struct({ session: Schema.String }))
const sessions = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      pid: Schema.NullOr(Schema.Number),
      cwd: Schema.String,
      busy: Schema.Boolean,
      calls: Schema.Number,
    }),
  ),
)

test("ACP settings isolate row faults, expand secrets once and keep legacy rows compatible", () => {
  const settings = acpSettings(
    {
      good: {
        command: "peer",
        description: "Coding peer",
        env: { VALUE: "${PARENT}", API_KEY: "literal", DEMO_PASSWD: "literal-password" },
      },
      missing: { command: "peer", description: "Unavailable variable", env: { VALUE: "${UNSET}" } },
      empty: { command: "peer", description: "Empty variable", env: { VALUE: "${EMPTY}" } },
      invalid: { command: "peer", description: "Bad timeout", timeout_ms: 0 },
      whitespace: { command: "peer", description: "Blank model", model: " " },
      legacy: ["peer", "--stdio"],
      disabled: { command: "absent", description: "Disabled peer", enabled: false },
    },
    { PARENT: "${NESTED}", NESTED: "must-not-expand", EMPTY: "" },
  )
  expect(settings.agents.map((agent) => agent.name)).toEqual(["good", "legacy", "disabled"])
  expect(settings.faults.map((row) => row.name)).toEqual(["missing", "empty", "invalid", "whitespace"])
  expect(settings.faults[1].issue).toBe("Unset environment variables: EMPTY")
  expect(settings.agents[0].env.VALUE).toBe("${NESTED}")
  expect(settings.agents[0].secrets).toEqual(["literal-password", "${NESTED}"])
  expect(settings.agents[1]).toMatchObject({ command: "peer", args: ["--stdio"], permissions: "ask" })
  expect(acpEnvironment(settings.agents[0])).toMatchObject({ VALUE: "${NESTED}", API_KEY: "literal" })
  expect(acpEnvironment(settings.agents[0])).not.toHaveProperty("OPENCODE_NEXUS_ACP_AGENTS")
  expect(() => acpSettings({ "Invalid Name": {} })).toThrow("names")
})

test("ACP configuration migrates legacy rows, redacts credentials and activates healthy siblings without spawning", async () => {
  const fixture = await acpFixture()
  const module = (await builtinExtensions(undefined, fixture.storage)).find(
    (module) => module.descriptor.id === "nexus.acp-client",
  )!
  const configuration = new Configuration(fixture.storage + "/settings.json")
  await configuration.change(
    { ...module.descriptor, configuration_version: 1 },
    {
      id: module.descriptor.id,
      enabled: true,
      operations: [
        {
          op: "set",
          path: ["agents"],
          value: {
            peer: fixture.row({ env: { API_KEY: "private-test-token" } }),
            legacy: [process.execPath, fixture.peer],
            broken: { command: 42, description: "Invalid command" },
            disabled: { command: "/missing-executable", description: "Disabled", enabled: false },
          },
        },
      ],
    },
  )
  const manager = new ExtensionManager(
    configuration,
    [module],
    fixture.work,
    new AbortController().signal,
    async () => {},
  )
  try {
    await manager.start()
    expect(fixture.events).toEqual([])
    expect(manager.tools().map((tool) => tool.definition.name)).toEqual(["delegate_agent"])
    expect(manager.list()[0]).toMatchObject({ active: true, ready: false })
    expect(JSON.stringify(manager.list())).not.toContain("private-test-token")
    expect(manager.list()[0].configuration).toMatchObject({ agents: { peer: { env: "[saved]" } } })
    expect(await manager.command("acp.list", { action: "acp.list" })).toMatchObject({
      agents: [{ name: "peer" }, { name: "legacy" }, { name: "disabled" }],
      faults: [{ name: "broken" }],
    })
    expect(await manager.command("acp.sessions", { action: "acp.sessions" })).toEqual([])
    await expect(manager.command("not.loaded", {})).rejects.toThrow("not loaded")
    const invalid = new AcpClient({ directory: fixture.row({ command: fixture.work }) })
    await expect(invalid.check()).rejects.toThrow("executable not found")
    await invalid.close()
  } finally {
    await manager.close()
    await fixture.close()
  }
})

test("terminal authentication is reported without invoking an interactive login", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient(
    { peer: fixture.row({ env: { AUTH_REQUIRED: "1", TERMINAL_AUTH: "1" }, auth_method: "terminal-login" }) },
    { storage: fixture.storage },
  )
  try {
    const result = await client.tool()!.execute({ agent: "peer", prompt: "first" }, fixture.context())
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("acp_auth_required")
    expect(result.content).toContain("terminal-login (terminal)")
    expect(fixture.events.some((event) => event.event === "authenticate")).toBe(false)
    expect(await client.command({ action: "acp.sessions" })).toEqual([])
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("ACP sessions reuse one child, authenticate once, select a model, and retain birth placement", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient(
    { peer: fixture.row({ env: { AUTH_REQUIRED: "1" }, model: "picked" }) },
    { storage: fixture.storage, directory: fixture.work },
  )
  const tool = client.tool()!
  try {
    await client.check()
    expect(fixture.events).toHaveLength(0)
    const first = await tool.execute({ agent: "peer", prompt: "first" }, fixture.context())
    expect(first.is_error).toBe(false)
    expect(first.structured_content).toMatchObject({ usage: null })
    const id = sessionID(first.structured_content).session
    const initial = sessions(await client.command({ action: "acp.sessions" }))[0]
    expect(String(first.content)).toContain('"model":"picked"')
    const second = await tool.execute(
      { agent: "peer", prompt: "second", session: id },
      fixture.context({ directory: fixture.root }),
    )
    expect(second.is_error).toBe(false)
    expect(sessionID(second.structured_content).session).toBe(id)
    expect(String(second.content)).toContain(fixture.work)
    expect(fixture.events.filter((event) => event.event === "initialize")).toHaveLength(1)
    expect(fixture.events.filter((event) => event.event === "authenticate")).toHaveLength(1)
    expect(fixture.events.filter((event) => event.event === "model")).toHaveLength(1)
    expect(
      fixture.events.filter((event) => event.event === "new").every((event) => JSON.stringify(event.mcp) === "[]"),
    ).toBe(true)
    await expect(
      tool.execute({ agent: "peer", prompt: "foreign", session: id }, fixture.context({ conversation: "other" })),
    ).rejects.toThrow("owned")
    await mkdir(fixture.work + "/nested")
    const moved = await tool.execute(
      { agent: "peer", prompt: "move", session: id, workdir: "nested" },
      fixture.context(),
    )
    expect(moved.is_error).toBe(true)
    expect(moved.content).toContain("fixed")
    const opened = await tool.execute({ agent: "peer", prompt: "new", workdir: "nested" }, fixture.context())
    expect(opened.is_error).toBe(false)
    const current = sessions(await client.command({ action: "acp.sessions" }))
    expect(current).toHaveLength(2)
    expect(current.every((row) => row.pid === initial.pid)).toBe(true)
    expect(current[1].cwd).toBe(fixture.work + "/nested")
    const probe = await client.command({ action: "acp.probe", agent: "peer" })
    expect(probe).toMatchObject({
      protocolVersion: 1,
      agentInfo: { name: "Fixture" },
      authMethods: [{ id: "login", type: "agent" }],
    })
    expect(sessions(await client.command({ action: "acp.sessions" }))).toHaveLength(2)
    await client.command({ action: "acp.kill", session: id })
    expect(sessions(await client.command({ action: "acp.sessions" }))).toEqual([])
    expect(await client.command({ action: "acp.logs", session: id })).toContain("session/set_config_option")
    await expect(tool.execute({ agent: "peer", prompt: "old", session: id }, fixture.context())).rejects.toThrow(
      "ended",
    )
  } finally {
    await client.close()
    await fixture.close()
  }
}, 15000) // A resident child and an independent real SDK probe exercise authentication and session configuration.

test("a refused ACP prompt keeps its session while a child exit preserves partial output and the exit reason", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient(
    { peer: fixture.row({ env: { DEMO_PASSWD: "fixture-password" } }) },
    { storage: fixture.storage, directory: fixture.work },
  )
  const tool = client.tool()!
  try {
    const refused = await tool.execute({ agent: "peer", prompt: "refuse" }, fixture.context())
    expect(refused).toMatchObject({ is_error: true, structured_content: { stopReason: "refused" } })
    const id = sessionID(refused.structured_content).session
    const exited = await tool.execute({ agent: "peer", session: id, prompt: "exit" }, fixture.context())
    expect(exited).toMatchObject({ is_error: true, structured_content: { session: id, stopReason: "exited" } })
    expect(exited.content).toContain("Partial answer [redacted]")
    expect(exited.content).toContain("ACP answer truncated.")
    expect(exited.content).toContain('ACP agent "peer" exited (status 3)')
    expect(exited.content).toContain("stderr: Fixture exit: [redacted]")
    expect(exited.content).not.toContain("fixture-password")
    expect(await client.command({ action: "acp.sessions" })).toEqual([])
    await expect(tool.execute({ agent: "peer", session: id, prompt: "again" }, fixture.context())).rejects.toThrow(
      "exited (status 3); omit session",
    )
    const fresh = await tool.execute({ agent: "peer", prompt: "again" }, fixture.context())
    expect(fresh.is_error).toBe(false)
    expect(sessionID(fresh.structured_content).session).not.toBe(id)
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("ACP permission decisions use tracked calls and the shared floor, never standing grants or editor filesystem access", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient(
    { peer: fixture.row({ env: { PROTECTED_PATH: fixture.storage + "/credential" } }) },
    { storage: fixture.storage + "/acp", protectedRoots: [fixture.storage] },
  )
  try {
    const result = await client.tool()!.execute({ agent: "peer", prompt: "permissions" }, fixture.context())
    expect(result.is_error).toBe(false)
    expect(result.content).toContain("no,no,once decline -32601")
    expect(result.structured_content).toMatchObject({ calls: 3, refused: 2 })
    expect(result.content).toContain("Which branch?")
    const id = sessionID(result.structured_content).session
    const log = await client.command({ action: "acp.logs", session: id })
    expect(log).toContain('"floor_refused":true')
    expect(log).toContain('"optionId":"once"')
    expect(log).not.toContain('"optionId":"always"}')
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("canceled prompts remain quarantined until their response and late updates cannot enter a continuation", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row() }, { storage: fixture.storage })
  const owner = new AbortController()
  const tool = client.tool()!
  try {
    const first = await tool.execute({ agent: "peer", prompt: "first" }, fixture.context())
    const id = sessionID(first.structured_content).session
    const initial = sessions(await client.command({ action: "acp.sessions" }))[0]
    const pending = tool.execute(
      { agent: "peer", prompt: "cancelme", session: id },
      fixture.context({ signal: owner.signal }),
    )
    void pending.catch(() => {})
    const prompting = await fixture.wait("prompt", (event) => event.prompt === "cancelme")
    owner.abort(new Error("stop delegated task"))
    await expect(pending).rejects.toThrow("stop delegated task")
    await fixture.wait("cancel")
    const blocked = await tool.execute({ agent: "peer", prompt: "too early", session: id }, fixture.context())
    expect(blocked.is_error).toBe(true)
    expect(blocked.content).toContain("still finishing")
    fixture.release("late-" + prompting.pid + "-" + prompting.session)
    await eventually(async () => !sessions(await client.command({ action: "acp.sessions" }))[0].busy)
    const followed = await tool.execute({ agent: "peer", prompt: "follow-up", session: id }, fixture.context())
    expect(followed.is_error).toBe(false)
    expect(String(followed.content)).toContain("follow-up")
    expect(String(followed.content)).not.toContain("late output")
    expect(sessions(await client.command({ action: "acp.sessions" }))[0].pid).toBe(initial.pid)
    expect(await client.command({ action: "acp.logs", session: id })).toContain("late output")
  } finally {
    fixture.release("unused")
    await client.close()
    await fixture.close()
  }
})

test("a queued deadline cannot terminate another prompt's child or open a late session", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row() }, { storage: fixture.storage })
  const deadline = new AbortController()
  try {
    const active = client.tool()!.execute({ agent: "peer", prompt: "cancelme" }, fixture.context())
    const started = await fixture.wait("prompt")
    const queued = client
      .tool()!
      .execute({ agent: "peer", prompt: "queued" }, fixture.context({ signal: deadline.signal }))
    deadline.abort(new ClaimDeadline("queued deadline"))
    expect((await queued).structured_content).toMatchObject({ stopReason: "timed_out" })
    expect(sessions(await client.command({ action: "acp.sessions" }))).toMatchObject([{ pid: started.pid, busy: true }])
    fixture.release("late-" + started.pid + "-" + started.session)
    await active
    expect(sessions(await client.command({ action: "acp.sessions" }))).toHaveLength(1)
    expect(fixture.events.filter((event) => event.event === "prompt")).toHaveLength(1)
    expect(fixture.events.filter((event) => event.event === "new")).toHaveLength(1)
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("a delegated execution deadline terminates its child and sessions", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row() }, { storage: fixture.storage })
  const owner = new AbortController()
  try {
    const first = await client.tool()!.execute({ agent: "peer", prompt: "first" }, fixture.context())
    const id = sessionID(first.structured_content).session
    const pending = client
      .tool()!
      .execute({ agent: "peer", prompt: "deadline", session: id }, fixture.context({ signal: owner.signal }))
    await fixture.wait("prompt", (event) => event.prompt === "deadline")
    owner.abort(new ClaimDeadline("fixture deadline"))
    const result = await pending
    expect(result.is_error).toBe(true)
    expect(result.structured_content).toMatchObject({ stopReason: "timed_out" })
    expect(sessions(await client.command({ action: "acp.sessions" }))).toEqual([])
    await expect(
      client.tool()!.execute({ agent: "peer", prompt: "stale", session: id }, fixture.context()),
    ).rejects.toThrow("ended")
    const fresh = await client.tool()!.execute({ agent: "peer", prompt: "fresh" }, fixture.context())
    expect(fresh.is_error).toBe(false)
    expect(sessionID(fresh.structured_content).session).not.toBe(id)
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("canceling while an approval is pending cannot grant a delayed allow-once answer", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row({ permissions: "ask" }) }, { storage: fixture.storage })
  const owner = new AbortController()
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<string>()
  try {
    const pending = client.tool()!.execute(
      { agent: "peer", prompt: "waiting-permission" },
      fixture.context({
        signal: owner.signal,
        ask: async () => {
          asked.resolve()
          return answer.promise
        },
      }),
    )
    void pending.catch(() => {})
    await asked.promise
    owner.abort(new Error("cancel while waiting"))
    await expect(pending).rejects.toThrow("cancel while waiting")
    answer.resolve("Allow once")
    expect(await fixture.wait("permission-result")).toMatchObject({ outcome: { outcome: "cancelled" } })
  } finally {
    answer.resolve("Deny")
    await client.close()
    await fixture.close()
  }
})

test("host release closes every remote ACP session before retiring its child", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row() }, { storage: fixture.storage })
  try {
    const tool = client.tool()!
    expect((await tool.execute({ agent: "peer", prompt: "first" }, fixture.context())).is_error).toBe(false)
    expect((await tool.execute({ agent: "peer", prompt: "second" }, fixture.context())).is_error).toBe(false)
    await client.release("workspace", "conversation")
    expect(
      fixture.events
        .filter((event) => event.event === "close")
        .map((event) => event.session)
        .sort(),
    ).toEqual(
      fixture.events
        .filter((event) => event.event === "prompt")
        .map((event) => event.session)
        .sort(),
    )
    expect(fixture.events.filter((event) => event.event === "close")).toHaveLength(2)
    expect(await client.command({ action: "acp.sessions" })).toEqual([])
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("releasing a child during initialization cannot publish a late session or retire its replacement", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row({ env: { STARTUP_GATE: "1" } }) }, { storage: fixture.storage })
  try {
    const opening = client.tool()!.execute({ agent: "peer", prompt: "old" }, fixture.context())
    const first = await fixture.wait("initialize")
    await client.command({ action: "acp.release", workspace: "workspace", conversation: "conversation" })
    expect((await opening).is_error).toBe(true)
    const replacement = client.tool()!.execute({ agent: "peer", prompt: "new" }, fixture.context())
    const next = await fixture.wait("initialize", (event) => event.pid !== first.pid)
    fixture.release("startup-" + next.pid)
    const result = await replacement
    expect(result.is_error).toBe(false)
    fixture.release("startup-" + first.pid)
    expect(sessions(await client.command({ action: "acp.sessions" }))).toHaveLength(1)
    expect(sessions(await client.command({ action: "acp.sessions" }))[0]).toMatchObject({ pid: next.pid })
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("configured secrets are redacted from replies and JSONL capture keys and values", async () => {
  const fixture = await acpFixture()
  const secret = 'fixture-"credential"\\value\nsecond line'
  const client = new AcpClient({ peer: fixture.row({ env: { DEMO_PASSWD: secret } }) }, { storage: fixture.storage })
  const published: string[] = []
  const progress: string[] = []
  try {
    const result = await client.tool()!.execute(
      { agent: "peer", prompt: "secret" },
      fixture.context({
        progress: async (text) => {
          progress.push(text)
        },
        publish: async (blob, name) => {
          published.push(await blob.text())
          return { type: "resource_link", uri: "nexus://uploads/transcript", name }
        },
      }),
    )
    expect(result.is_error).toBe(false)
    expect(progress.length).toBeGreaterThan(0)
    expect(result.structured_content).toMatchObject({
      usage: { used: 3, size: 100, _meta: { "[redacted]": ["[redacted]"] } },
    })
    expect(result.structured_content).not.toHaveProperty("usage.sessionUpdate")
    expect(progress.join("\n")).toContain("[redacted]")
    expect(progress.join("\n")).not.toContain("second line")
    expect(JSON.stringify(result)).not.toContain("second line")
    expect(JSON.stringify(result)).toContain("[redacted]")
    expect(published).toHaveLength(1)
    const frames = published[0]
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(JSON.stringify(frames)).not.toContain("second line")
    expect(JSON.stringify(frames)).toContain('"[redacted]":"key fixture"')
    expect(
      frames.some((frame) => frame.direction === "in" && JSON.stringify(frame.message).includes("[redacted]")),
    ).toBe(true)
    expect(result.content).toMatchObject([
      { type: "text" },
      { type: "resource_link", uri: "nexus://uploads/transcript" },
    ])
  } finally {
    await client.close()
    await fixture.close()
  }
})

test("delegated tool calls and plans report redacted progress without becoming assistant text", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient(
    { peer: fixture.row({ env: { CREDENTIAL_TOKEN: "fixture-progress-secret" } }) },
    { storage: fixture.storage },
  )
  const progress: string[] = []
  try {
    const work = client.tool()!.execute(
      { agent: "peer", prompt: "progress" },
      fixture.context({
        progress: async (text) => {
          progress.push(text)
        },
      }),
    )
    await fixture.wait("progress-sent")
    await eventually(async () => progress.some((text) => text.includes("Plan [redacted]")))
    expect(progress.some((text) => text.includes("Inspect [redacted]"))).toBe(true)
    expect(progress.join("\n")).not.toContain("fixture-progress-secret")
    fixture.release("progress")
    const result = await work
    expect(result.content).toContain("finished")
    expect(result.content).not.toContain("Plan ")
  } finally {
    fixture.release("progress")
    await client.close()
    await fixture.close()
  }
})

test("delegation bounds UTF-8 answer and progress while publishing omitted output", async () => {
  const fixture = await acpFixture()
  const client = new AcpClient({ peer: fixture.row() }, { storage: fixture.storage })
  const tool = client.tool()!
  const progress: string[] = []
  const transcripts: string[] = []
  const context = fixture.context({
    progress: async (text) => {
      progress.push(text)
    },
    publish: async (blob, name) => {
      transcripts.push(await blob.text())
      return { type: "resource_link", uri: "nexus://uploads/transcript", name }
    },
  })

  try {
    const bytes = await tool.execute({ agent: "peer", prompt: "output-bytes" }, context)
    expect(bytes.is_error).toBe(false)
    expect(bytes.content).toMatchObject([
      {
        type: "text",
        text: expect.stringMatching(/^First line\n\n\[ACP answer truncated\. See the attached transcript\.\]/),
      },
      { type: "resource_link" },
    ])
    expect(transcripts[0]).toContain("語".repeat(25000))
    expect(progress).toContain("final progress")
    expect(progress.every((text) => Buffer.byteLength(text) <= 4096 && !text.includes("�"))).toBe(true)

    const lines = await tool.execute({ agent: "peer", prompt: "output-lines" }, context)
    expect(lines.is_error).toBe(false)
    expect(lines.content).toMatchObject([
      { type: "text", text: expect.stringContaining("entry\n".repeat(1999) + "entry\n\n[ACP answer truncated.") },
      { type: "resource_link" },
    ])
    expect(JSON.stringify(lines.content)).not.toContain("omitted last line")
    expect(transcripts[1]).toContain("omitted last line")
    const session = sessionID(bytes.structured_content).session
    for (let index = 0; index < 2; index++)
      await tool.execute({ agent: "peer", session, prompt: "output-bytes" }, context)

    const capture = transcripts.at(-1)!
    expect(capture.length).toBeGreaterThan(65536)
    expect(await client.command({ action: "acp.logs", session })).toBe(capture)
    await client.command({ action: "acp.kill", session })
    const retired = String(await client.command({ action: "acp.logs", session }))
    expect(retired.startsWith(capture)).toBe(true)
    expect(
      retired
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ method: "initialize" }) }))
  } finally {
    await client.close()
    await fixture.close()
  }
})

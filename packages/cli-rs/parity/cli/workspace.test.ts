// Both clients talk to one real owner. The only external dependency replaced here is the model endpoint.
import { expect, test } from "bun:test"
import { readdir, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { FileSharing } from "../../../cli/src/services/workspace-sharing/owner"
import { toolCallStream } from "../../../cli/test/acp/subprocess"
import { command, sandbox, type Side } from "./client"
import { env } from "../scenarios/D.1/ts"

function deadline(event: string) {
  return new Promise<never>((_, reject) => {
    AbortSignal.timeout(30_000).addEventListener("abort", () => reject(new Error("Timed out waiting for " + event)))
  })
}

async function workspace(flags: string) {
  const box = await sandbox({
    ...env,
    OPENCODE_FLAGS: flags,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_FFF: "1",
    OPENCODE_FILEWATCHER_DISABLE: "1",
  })
  // The owner requires a canonical path even when /tmp itself is a symlink.
  const root = await realpath(box.root)
  const cwd = await realpath(box.cwd)
  const spool = path.join(root, "shared files")
  const shared = ["--workspace-sharing", spool]
  const config = path.join(root, "config")
  const environment = {
    ...box.env,
    OPENCODE_PASSWORD: crypto.randomUUID(),
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_DB: path.join(root, "opencode.db"),
    OPENCODE_MODELS_PATH: path.join(root, "models.json"),
  }
  const invoke = async (side: Side, args: string[], input = "") => {
    // Explicit-server runs have to reach the API natively even when no TS executable is available.
    const child = Bun.spawn(command(side, args), {
      cwd,
      env: args.includes("--server") ? { ...environment, OPENCODE_TS_BIN: "/nonexistent/opencode-ts" } : environment,
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout, stderr, exit }
  }
  return {
    root,
    cwd,
    config,
    spool,
    shared,
    environment,
    invoke,
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test.each(["-subagent_join", "subagent_join"])(
  "shared tasks and native message admission with %s",
  async (flags) => {
    await using box = await workspace(flags)
    const calls: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const cancelling = Promise.withResolvers<void>()
    const received = Promise.withResolvers<string>()
    await using model = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
        const body = await request.text()
        calls.push(body)
        if (body.includes("hold-for-replay")) {
          entered.resolve()
          await release.promise
        }
        if (body.includes("hold-for-cancel")) {
          cancelling.resolve()
          if (!request.signal.aborted)
            await new Promise<void>((resolve) =>
              request.signal.addEventListener("abort", () => resolve(), { once: true }),
            )
          return new Response(null, { status: 499 })
        }
        if (body.includes("send-cross-session") && !body.includes("forwarded-once"))
          return toolCallStream("call_step4", "execute", {
            code: 'return await tools.opencode.session.prompt({ sessionID: "ses_direct_4", text: "forwarded-once" })',
          })
        if (body.includes("forwarded-once") && !body.includes("send-cross-session")) received.resolve(body)
        const chunks = [
          { choices: [{ delta: { role: "assistant", content: "workspace answer" }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
        ]
        return new Response(
          chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
          {
            headers: { "content-type": "text/event-stream" },
          },
        )
      },
    })
    await Bun.write(box.environment.OPENCODE_MODELS_PATH, "{}")
    await Bun.write(
      path.join(box.config, "opencode.json"),
      JSON.stringify({
        update: "disable",
        model: "test/test-model",
        providers: {
          test: {
            name: "Test",
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { apiKey: "fake-test-key", baseURL: model.url.origin + "/v1" },
            models: {
              "test-model": {
                name: "Test",
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                cost: { input: 0, output: 0 },
                limit: { context: 100000, output: 1000 },
              },
            },
          },
        },
      }),
    )
    const owner = Bun.spawn(command("ts", ["serve", ...box.shared, "--port", "0"]), {
      cwd: box.cwd,
      env: box.environment,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
      killSignal: "SIGKILL",
    })
    const errors = new Response(owner.stderr).text()
    const ready = Promise.withResolvers<string>()
    const output = (async () => {
      const decoder = new TextDecoder()
      let log = ""
      for await (const chunk of owner.stdout) {
        log += decoder.decode(chunk, { stream: true })
        const url = log.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)\n/)?.[1]
        if (url && log.includes("workspace sharing ready")) ready.resolve(url)
      }
      ready.reject(new Error("Owner exited before readiness: " + (await errors)))
    })()
    const task = (side: Side, op: string, id: string) => box.invoke(side, ["task", op, id, ...box.shared])
    const run = (id: string) => ["run", ...box.shared, "--request-id", id, "--title", id, "--format", "json"]
    try {
      const url = await Promise.race([ready.promise, deadline("owner readiness")])
      const users = async (session: string) => {
        const response = await fetch(url + "/api/session/" + session + "/message", {
          headers: { authorization: "Basic " + btoa("opencode:" + box.environment.OPENCODE_PASSWORD) },
        })
        expect(response.status).toBe(200)
        const page = (await response.json()) as {
          data: { id: string; type: string; text: string; metadata?: { sessionOrigin?: { sessionID: string } } }[]
        }
        return page.data
          .filter((message) => message.type === "user")
          .map((message) => ({ id: message.id, text: message.text, from: message.metadata?.sessionOrigin?.sessionID }))
      }

      // The Rust process must exit while the owner is still blocked in the model call.
      const args = run("shared-1")
      const detached = await box.invoke("rs", [...args, "--detach"], "hold-for-replay")
      expect(detached.exit, detached.stderr).toBe(0)
      const admitted = JSON.parse(detached.stdout)
      expect(admitted.id).toBe("shared-1")
      expect(detached.stderr).toBe("Workspace task shared-1; Session " + admitted.sessionID + "\n")
      await Promise.race([entered.promise, deadline("model request")])
      const running = await task("ts", "status", admitted.id)
      expect(running.exit, running.stderr).toBe(0)
      expect(JSON.parse(running.stdout)).toMatchObject({ state: "running", starts: 1, messageID: admitted.messageID })
      expect(await task("rs", "status", admitted.id)).toEqual(running)
      expect(await task("rs", "result", admitted.id)).toEqual(running)
      const duplicate = await box.invoke("ts", [...args, "--detach"], "hold-for-replay")
      expect(duplicate).toEqual(detached)
      expect(calls).toHaveLength(1)
      release.resolve()
      const replay = await box.invoke("ts", args, "hold-for-replay")
      expect(replay.exit, replay.stderr).toBe(0)
      expect(replay.stdout).toContain("workspace answer")
      expect(await box.invoke("rs", args, "hold-for-replay")).toEqual(replay)
      const result = await task("rs", "result", admitted.id)
      expect(result.exit, result.stderr).toBe(0)
      expect(await task("ts", "result", admitted.id)).toEqual(result)
      expect(JSON.parse(result.stdout)).toMatchObject({
        id: admitted.id,
        sessionID: admitted.sessionID,
        messageID: admitted.messageID,
        starts: 1,
        state: "completed",
        output: { stdout: replay.stdout, stderr: replay.stderr.slice(detached.stderr.length) },
      })
      const conflict = await box.invoke("rs", args, "changed")
      expect(conflict.exit).toBe(1)
      expect(conflict.stderr).toContain("Request ID conflict")
      expect(await box.invoke("ts", args, "changed")).toEqual(conflict)
      const list = ["session", "list", ...box.shared, "--format", "json"]
      const sessions = await box.invoke("rs", list)
      expect(sessions.exit, sessions.stderr).toBe(0)
      expect(await box.invoke("ts", list)).toEqual(sessions)
      expect(JSON.parse(sessions.stdout).map((session: { id: string }) => session.id)).toEqual([admitted.sessionID])
      const table = ["session", "list", ...box.shared, "-n", "1"]
      const listing = await box.invoke("rs", table)
      expect(listing.stdout).toContain("shared-1")
      expect(await box.invoke("ts", table)).toEqual(listing)
      const sharedMessage = { id: admitted.messageID, text: "hold-for-replay", from: undefined }
      expect(await users(admitted.sessionID)).toEqual([sharedMessage])
      expect(await readdir(path.join(box.spool, "tasks"))).toEqual(["shared-1.json"])
      expect(calls).toHaveLength(1)

      // This separate admission starts in Rust. The TS owner always uses its own executable for shared runs.
      const direct = ["run", "--server", url, "--message-id", "msg_direct_4", "--format", "json"]
      const session = [...direct, "--session", "ses_direct_4", "--title", "Direct"]
      const first = await box.invoke("rs", session, "original")
      expect(first.exit, first.stderr).toBe(0)
      expect(first.stdout).toContain("workspace answer")
      expect(calls).toHaveLength(2)
      const retry = await box.invoke("ts", session, "ignored retry")
      expect(retry.exit, retry.stderr).toBe(0)
      expect(retry.stdout).toContain("workspace answer")
      expect(await box.invoke("rs", session, "ignored retry")).toEqual(retry)
      const directMessage = { id: "msg_direct_4", text: "original", from: undefined }
      expect(await users("ses_direct_4")).toEqual([directMessage])
      const reuse = [...direct, "--session", admitted.sessionID]
      const rejected = await box.invoke("rs", reuse, "wrong session")
      const tsRejected = await box.invoke("ts", reuse, "wrong session")
      for (const response of [rejected, tsRejected]) {
        expect(response.exit, response.stderr).toBe(1)
        expect(response.stderr).toBe("")
        expect(JSON.parse(response.stdout)).toEqual({
          type: "error",
          timestamp: expect.any(Number),
          sessionID: admitted.sessionID,
          error: {
            type: "unknown",
            message: "Prompt message ID conflicts with an existing durable record: msg_direct_4",
          },
        })
      }
      expect(await users(admitted.sessionID)).toEqual([sharedMessage])
      expect(calls).toHaveLength(2)

      const cancel = run("cancel-1")
      const attached = box.invoke("rs", cancel, "hold-for-cancel")
      await Promise.race([
        cancelling.promise,
        deadline("cancellable request"),
        attached.then((result) => {
          throw new Error("Run exited before cancellation: " + JSON.stringify(result))
        }),
      ])
      const stopped = await task("rs", "cancel", "cancel-1")
      expect(stopped.exit, stopped.stderr).toBe(0)
      const cancelled = await attached
      expect(cancelled.exit, cancelled.stderr).toBe(130)
      expect(await box.invoke("ts", cancel, "hold-for-cancel")).toEqual(cancelled)
      expect(await task("ts", "cancel", "cancel-1")).toEqual(await task("rs", "status", "cancel-1"))
      const final = await task("rs", "result", "cancel-1")
      expect(JSON.parse(final.stdout)).toMatchObject({ state: "cancelled", starts: 1, exitCode: 130 })
      expect(calls).toHaveLength(3)

      // A replay must not invoke the tool twice or wake the recipient again.
      const send = [...run("sender-1"), "--auto"]
      const sent = await box.invoke("rs", send, "send-cross-session")
      expect(sent.exit, sent.stderr).toBe(0)
      expect(await box.invoke("ts", send, "send-cross-session")).toEqual(sent)
      const sender = JSON.parse((await task("rs", "result", "sender-1")).stdout).sessionID
      const request = await Promise.race([received.promise, deadline("cross-session delivery")])
      expect(request).toContain("[From session " + sender)
      expect(await users("ses_direct_4")).toEqual([
        { id: expect.stringMatching(/^msg_/), text: "forwarded-once", from: sender },
        directMessage,
      ])
      // The sender takes a tool step and an answer step. The recipient answers once.
      expect(calls).toHaveLength(6)
      expect((await readdir(box.root, { recursive: true })).filter((name) => /\.(db|sqlite)$/.test(name))).toEqual([
        "opencode.db",
      ])
    } finally {
      release.resolve()
      if (owner.exitCode === null) owner.kill("SIGINT")
      await owner.exited
      await output
    }
    expect(owner.exitCode, await errors).toBe(130)
  },
  150_000,
)

// Inject an unverified outcome at the adapter boundary without terminating a real worker or its children.
test("an owner rejects a conflicting durable task and never replays unknown work", async () => {
  await using box = await workspace("-subagent_join")
  const lease = await FileSharing.acquire(box.spool, box.cwd)
  const starts: string[] = []
  const start = () =>
    FileSharing.start(lease, {
      async sessions() {
        return []
      },
      async run(task) {
        starts.push(task.id)
        return task.id === "unknown"
          ? { state: "indeterminate", exitCode: 1, stdout: "", stderr: "", reason: "settlement unavailable" }
          : { state: "completed", exitCode: 0, stdout: "done", stderr: "" }
      },
    })
  const run = (side: Side, id: string, text: string) =>
    box.invoke(side, ["run", ...box.shared, "--request-id", id], text)
  const first = await start()
  try {
    const saved = await run("ts", "saved", "original")
    expect(saved.exit, saved.stderr).toBe(0)
  } finally {
    await first.stop()
  }
  // Keep the task but remove this fixture's request and reply so validation reaches the owner.
  for (const directory of ["requests", "replies"]) await rm(path.join(box.spool, directory, "saved.json"))
  const owner = await start()
  try {
    const conflict = await run("rs", "saved", "changed")
    expect(conflict.exit).toBe(1)
    expect(conflict.stderr).toContain("task_id_conflict")
    expect(await run("ts", "saved", "changed")).toEqual(conflict)
    const unknown = await run("rs", "unknown", "once")
    expect(unknown.exit).toBe(1)
    expect(unknown.stderr).toContain("outcome unknown")
    expect(unknown.stderr).toContain("Do not resubmit with a new ID")
    expect(await run("ts", "unknown", "once")).toEqual(unknown)
    const blocked = await run("rs", "another", "once")
    expect(blocked.exit).toBe(1)
    expect(blocked.stderr).toContain("settlement unavailable")
    expect(starts).toEqual(["saved", "unknown"])
  } finally {
    await owner.stop()
    await lease.release()
  }
}, 60_000)

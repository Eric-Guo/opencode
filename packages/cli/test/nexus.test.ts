import { NodeServices } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { Command } from "effect/cli"
import { join } from "node:path"
import { Service } from "@opencode/client/effect/service"
import { OPENCODE_VERSION } from "../src/version"
import { Commands } from "../src/commands/commands"

async function register(home: string, url: string) {
  await Bun.write(
    join(home, "state", "opencode", "service-local.json"),
    JSON.stringify({
      id: "nexus-cli-test",
      version: OPENCODE_VERSION,
      url,
      pid: process.pid,
      provenance: await Effect.runPromise(Service.provenance),
    }),
  )
}

test("Nexus production commands parse one-shot policy and API-key stdin without requiring a prompt", async () => {
  const received: unknown[] = []
  const command = Commands.commands.nexus.spec.pipe(
    Command.withHandler((input) =>
      Effect.sync(() => {
        received.push({
          action: input.action,
          prompt: Option.getOrUndefined(input.prompt),
          code: Option.getOrUndefined(input.codeMode),
          format: input.outputFormat,
          print: input.print,
          keys: input.apiKeyStdin,
        })
      }),
    ),
  )
  for (const args of [
    ["run", "Inspect this project", "--no-code-mode", "--output-format", "json", "-p"],
    ["pair", "--api-key-stdin"],
    ["settings", "--json", '{"subagent_default":false}'],
  ])
    await Effect.runPromise(
      Command.runWith(command, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer)),
    )
  expect(received).toEqual([
    { action: "run", prompt: "Inspect this project", code: false, format: "json", print: true, keys: false },
    { action: "pair", prompt: undefined, code: undefined, format: "text", print: false, keys: true },
    { action: "settings", prompt: undefined, code: undefined, format: "text", print: false, keys: false },
  ])
})

test("Nexus ACP parses launch mode, model and runner independently of pairing options", async () => {
  const received: unknown[] = []
  const command = Commands.commands.nexus.spec.pipe(
    Command.withHandler((input) =>
      Effect.sync(() => {
        received.push({
          action: input.action,
          mode: Option.getOrUndefined(input.mode),
          model: Option.getOrUndefined(input.model),
          runner: Option.getOrUndefined(input.runner),
        })
      }),
    ),
  )
  await Effect.runPromise(
    Command.runWith(command, { version: "test" })([
      "acp",
      "--mode",
      "rules",
      "--model",
      "provider/model",
      "--runner",
      "remote",
    ]).pipe(Effect.provide(NodeServices.layer)),
  )
  expect(received).toEqual([{ action: "acp", mode: "rules", model: "provider/model", runner: "remote" }])
})

test("Nexus ACP explains missing Human member access without restarting a platform login", async () => {
  const { isolatedEnv } = await import("./fixture/environment")
  const { tmpdir } = await import("./fixture/tmpdir")
  await using home = await tmpdir()
  const commands: unknown[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info")
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: home.path } })
      if (url.pathname.endsWith("/nexus/status"))
        return Response.json({
          state: "ready",
          origin: url.origin,
          model: "model",
          directory: home.path,
          workspace: "w",
        })

      commands.push(await request.json())
      return Response.json(
        { _tag: "InvalidRequestError", message: "Connection has no member credential" },
        { status: 400 },
      )
    },
  })
  await register(home.path, server.url.href)
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", "nexus", "acp"], {
    cwd: join(import.meta.dir, ".."),
    env: isolatedEnv(home.path, { OPENCODE_NEXUS_ACP_AUTH: "1", NEXUS_MEMBER_TOKEN: undefined, NEXUS_URL: undefined }),
    stderr: "pipe",
  })
  const error = await new Response(child.stderr).text()
  expect(error).toContain("NEXUS_MEMBER_TOKEN")
  expect(error).not.toContain("UnknownError")
  expect(await child.exited).toBe(1)
  expect(commands).toEqual([{ action: "extension.call", name: "editor.auth.credential", input: {} }])
})

test("jobs, web-fetch and persona preserve their positional arguments and flags", async () => {
  const parsed: unknown[] = []
  const command = Commands.commands.nexus.spec.pipe(
    Command.withHandler((input) =>
      Effect.sync(() => {
        parsed.push([input.action, Option.getOrUndefined(input.prompt), input.words, input.raw])
      }),
    ),
  )
  for (const argv of [
    ["jobs", "chat", "create", "every", "2h", "Review the build"],
    ["web-fetch", "https://example.test", "--raw"],
    ["persona", "set", "-"],
  ])
    await Effect.runPromise(
      Command.runWith(command, { version: "test" })(argv).pipe(Effect.provide(NodeServices.layer)),
    )
  expect(parsed).toEqual([
    ["jobs", "chat", ["create", "every", "2h", "Review the build"], false],
    ["web-fetch", "https://example.test", [], true],
    ["persona", "set", ["-"], false],
  ])
})

// Bun's real PTY API is only available on POSIX.
test.skipIf(process.platform === "win32")(
  "Nexus run retires the TTY program status and preserves the SIGINT and SIGTERM exit codes",
  async () => {
    const { isolatedEnv } = await import("./fixture/environment")
    const { tmpdir } = await import("./fixture/tmpdir")
    await using home = await tmpdir()
    for (const scenario of [
      { signal: "SIGINT", code: 130 },
      { signal: "SIGTERM", code: 143 },
    ] as const) {
      const requested = Promise.withResolvers<void>()
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          if (new URL(request.url).pathname === "/api/experimental/nexus/run") {
            requested.resolve()
            return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
          }

          return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: home.path } })
        },
      })
      await register(home.path, server.url.href)
      const finished = Promise.withResolvers<void>()
      const decoder = new TextDecoder()
      let output = ""
      await using terminal = new Bun.Terminal({
        data: (_terminal, bytes) => {
          output += decoder.decode(bytes, { stream: true })
          if (output.includes("\x1b]7501;state=idle:app=opencode\x1b\\")) finished.resolve()
        },
      })
      const child = Bun.spawn([process.execPath, "run", "src/index.ts", "nexus", "run", "hello"], {
        cwd: import.meta.dir + "/..",
        env: isolatedEnv(home.path),
        terminal,
      })

      try {
        await Promise.race([
          requested.promise,
          child.exited.then((code) => {
            throw new Error(`CLI exited with ${code} before streaming: ${output}`)
          }),
        ])
        child.kill(scenario.signal)
        expect(await child.exited).toBe(scenario.code)
        await finished.promise
        expect(output.match(/\x1b\]7501;state=[^\x1b]+\x1b\\/g)).toEqual([
          "\x1b]7501;state=working:app=opencode\x1b\\",
          "\x1b]7501;state=idle:app=opencode\x1b\\",
        ])
      } finally {
        child.kill()
        server.stop(true)
      }
    }
  },
)

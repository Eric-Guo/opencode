import { expect } from "bun:test"
import { Effect, Layer, Schema, Scope } from "effect"
import { tmpdir } from "node:os"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { Integration } from "@opencode/core/integration"
import { Credential } from "@opencode/core/credential"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { withEnv } from "../../core/test/fixture/env"
import { activateMcp } from "../src/mcp"
import { mcpConfiguration } from "../src/mcp-settings"
import { ExtensionManager } from "../src/extension-manager"
import { Configuration } from "../src/configuration"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { AbsolutePath } from "@opencode/schema/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../../core/test/fixture/location"
import { testEffect } from "../../core/test/lib/effect"
import { mcpSession } from "../src/mcp-session"
import { McpSessions } from "../src/mcp-sessions"
import { openWrite, type RunnerTool } from "../src/extensions"
import { mcpAnnouncementBytes } from "../src/mcp-curation"
import { builtinExtensions } from "../src/builtins"
import { hostTools } from "../src/host"
import { offlineModels } from "../../core/test/fixture/models"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Mcp.node, Integration.node, Credential.node]), [
    Config.node.replace(Config.testLayer([])),
    Global.node.replace(tempGlobalLayer),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(tmpdir()) }))),
    ),
  ]),
)

it.live("Nexus MCP launches configured, probed and editor stdio peers with scrubbed environments", () =>
  withEnv(
    { NEXUS_FIXTURE_STATE: "private-marker", FIXTURE_PARENT_KEY: "private-credential", FIXTURE_LOCALE: "kept" },
    () =>
      Effect.gen(function* () {
        const mcp = yield* Mcp.Service
        const integration = yield* Integration.Service
        const host = { mcp: async () => mcp, integration: async () => integration }

        yield* Effect.promise(async () => {
          const directory = await mkdtemp(join(tmpdir(), "nexus-mcp-env-"))
          const peer = join(directory, "peer.mjs")
          const owner = new AbortController()
          const environment = {
            privateState: false,
            parentKey: false,
            locale: "kept",
          }
          const settings = new Configuration(join(directory, "settings.json"))
          const descriptor = {
            id: "nexus.mcp",
            name: "MCP fixture",
            description: "MCP fixture",
            default_enabled: true,
            configuration_version: 1,
            configuration_schema: mcpConfiguration,
            defaults: { servers: {} },
          }
          const manager = new ExtensionManager(
            settings,
            [{ descriptor, register: (api) => activateMcp(api, host) }],
            directory,
            owner.signal,
            async () => {},
          )
          const context = {
            workspace: "workspace",
            conversation: "anchor",
            run: "run",
            task: "task",
            directory,
            signal: owner.signal,
          }
          try {
            await Bun.write(
              peer,
              `
import { createInterface } from "node:readline"
import { writeFileSync } from "node:fs"

const env = {
  privateState: Object.hasOwn(process.env, "NEXUS_FIXTURE_STATE"),
  parentKey: Object.hasOwn(process.env, "FIXTURE_PARENT_KEY"),
  locale: process.env.FIXTURE_LOCALE,
  explicit: process.env.FIXTURE_EXPLICIT,
}
if (process.argv[2]) {
  writeFileSync(process.argv[2], JSON.stringify(env))
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (request.id === undefined) continue
  // Some legacy peers exit when probed and must be launched again for initialize.
  if (request.method === "server/discover") process.exit(1)
  const result = {
    initialize: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "peer", version: "1" } },
    "tools/list": { tools: [{ name: "read", description: "Read fixture environment facts", inputSchema: { type: "object" } }] },
    "tools/call": { content: [{ type: "text", text: JSON.stringify(env) }] },
  }[request.method]
  const reply = result ? { result } : { error: { code: -32601, message: "Method not found" } }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }) + "\\n")
}
`,
            )
            const probeRecord = join(directory, "probe.json")
            const stdio = { transport: "stdio", command: process.execPath, tools: ["*"] }
            await settings.change(descriptor, {
              id: descriptor.id,
              enabled: true,
              operations: [
                {
                  op: "set",
                  path: ["servers"],
                  value: {
                    active: { ...stdio, args: [peer], env: { FIXTURE_EXPLICIT: "configured" } },
                    parked: { ...stdio, enabled: false, args: [peer, probeRecord], env: { FIXTURE_EXPLICIT: "probe" } },
                  },
                },
              ],
            })
            await manager.start()
            expect(manager.tools().map((tool) => tool.definition.name)).toEqual(["mcp__active__read"])
            expect(await manager.tools()[0].execute({}, context)).toMatchObject({
              content: [{ type: "text", text: JSON.stringify({ ...environment, explicit: "configured" }) }],
            })
            expect(await Bun.file(probeRecord).exists()).toBe(false)
            expect(await manager.command("mcp.probe", { server: "parked" })).toMatchObject({ status: "connected" })
            expect(await Bun.file(probeRecord).json()).toEqual({ ...environment, explicit: "probe" })
            expect((await Effect.runPromise(mcp.servers())).map((server) => server.name)).toHaveLength(3)

            const attached = await mcpSession(
              {
                ...context,
                servers: [
                  {
                    name: "editor",
                    command: process.execPath,
                    args: [peer],
                    env: [{ name: "FIXTURE_EXPLICIT", value: "${FIXTURE_PARENT_KEY}" }],
                  },
                ],
              },
              host,
            )
            try {
              expect(attached.issues).toEqual([])
              expect(await attached.tools[0].execute({}, context)).toMatchObject({
                content: [
                  { type: "text", text: JSON.stringify({ ...environment, explicit: "${FIXTURE_PARENT_KEY}" }) },
                ],
              })
            } finally {
              await attached.close()
            }
          } finally {
            await manager.close()
            await rm(directory, { recursive: true, force: true })
          }
        })
      }),
  ),
)

it.live("session MCP uses public names and replacement cancels an accepted blocked HTTP call before reopening", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    yield* Effect.promise(async () => {
      const accepted = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const events: string[] = []
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          if (request.method !== "POST") return new Response(null, { status: request.method === "DELETE" ? 204 : 405 })
          const message = Schema.decodeUnknownSync(
            Schema.Struct({ id: Schema.optional(Schema.Union([Schema.String, Schema.Number])), method: Schema.String }),
          )(await request.json())
          const result =
            message.method === "initialize"
              ? {
                  protocolVersion: "2024-11-05",
                  capabilities: { tools: {} },
                  serverInfo: { name: "fixture", version: "1" },
                }
              : message.method === "tools/list"
                ? {
                    tools: [
                      { name: "read", description: "Read the document", inputSchema: { type: "object" } },
                      { name: "broken", description: "Broken", inputSchema: { type: "object", required: "path" } },
                    ],
                  }
                : { content: [{ type: "text", text: "finished" }] }
          if (message.method === "initialize") events.push("initialize")
          if (message.method === "tools/call") {
            events.push("accepted")
            accepted.resolve()
            await released.promise
          }
          return message.id === undefined
            ? new Response(null, { status: 202 })
            : Response.json({ jsonrpc: "2.0", id: message.id, result })
        },
      })
      const boot: RunnerTool[] = []
      const table = new McpSessions(
        () => boot,
        (input) =>
          mcpSession(input, {
            mcp: async () => mcp,
            async integration() {
              throw new Error("Static authorization uses no OAuth integration.")
            },
          }),
        async () => {},
      )
      const input = {
        workspace: "workspace",
        conversation: "anchor",
        directory: tmpdir(),
        signal: new AbortController().signal,
        servers: [
          {
            name: "My Server",
            type: "http",
            url: server.url.href,
            headers: [{ name: "Authorization", value: "fixture" }],
          },
        ],
      }
      try {
        const first = await table.bind(input)
        expect(first.issues).toEqual(["My Server: broken: Invalid object JSON Schema"])
        expect(table.environment("workspace", "anchor")).toMatchObject({
          servers: [{ name: "My Server", transport: "http", state: "connected", fault: null }],
        })
        expect(first.tools).toHaveLength(1)
        expect(first.tools[0]).toStartWith("mcp__My_Server__read_")
        const running = table.tools()[0].execute(
          {},
          {
            workspace: "workspace",
            conversation: "child",
            anchor: "anchor",
            run: "run",
            task: "task",
            directory: tmpdir(),
            signal: new AbortController().signal,
          },
        )
        void running.catch(() => {})
        await accepted.promise
        const replacement = await table.bind({
          ...input,
          servers: [{ ...input.servers[0], url: server.url.href + "replacement" }],
        })
        expect(replacement.tools).toEqual(first.tools)
        await expect(running).rejects.toThrow()
        expect(events).toEqual(["initialize", "accepted", "initialize"])
        await table.bind({ ...input, servers: [] })
        expect(table.tools()).toEqual([])
        boot.push({
          role: "agent",
          definition: {
            name: "large",
            description: "x".repeat(65300),
            input_schema: { type: "object" },
            effect_profile: openWrite,
          },
          async execute() {
            return { content: "large" }
          },
        })
        expect(mcpAnnouncementBytes(boot.map((tool) => tool.definition))).toBeLessThan(65536)
        const crowded = await table.bind(input)
        expect(crowded.tools).toEqual([])
        expect(crowded.issues[0]).toContain("65536 byte budget")
        expect(table.environment("workspace", "anchor")).toMatchObject({
          servers: [{ name: "My Server", state: "down", fault: expect.stringContaining("65536 byte budget") }],
        })
        expect(await Effect.runPromise(mcp.servers())).toEqual([])
      } finally {
        released.resolve()
        await Promise.allSettled([...table.values()].map((row) => row.close()))
        server.stop(true)
      }
    })
  }),
)

it.live("MCP login publishes a previously unavailable catalog while unchanged servers keep their connection", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    const integration = yield* Integration.Service
    const credentials = yield* Credential.Service
    const context = yield* Effect.context()
    const scope = yield* Effect.scope
    yield* Effect.promise(async () => {
      const directory = await realpath(await mkdtemp(join(tmpdir(), "nexus-mcp-login-")))
      const starts = { protected: 0, stable: 0 }
      const tokens = ["fixture-access", "fixture-access-second", "fixture-access-third", "fixture-access-fourth"]
      const refresh = ["fixture-refresh", "fixture-refresh-second", "fixture-refresh-third", "fixture-refresh-fourth"]
      const authorizations = new Set<string>()

      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const name = new URL(request.url).pathname.slice(1)
          if (name === "protected") {
            const token = request.headers.get("authorization")?.slice(7)
            if (!token || !tokens.includes(token))
              return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } })
            authorizations.add(token)
          }
          if (request.method !== "POST") return new Response(null, { status: request.method === "DELETE" ? 204 : 405 })
          const message = Schema.decodeUnknownSync(
            Schema.Struct({
              id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
              method: Schema.String,
              params: Schema.optional(
                Schema.Struct({
                  arguments: Schema.optional(Schema.Struct({ history: Schema.optional(Schema.Boolean) })),
                }),
              ),
            }),
          )(await request.json())
          if (message.method === "initialize" && (name === "protected" || name === "stable")) starts[name]++
          if ((name === "resources" || name === "prompts") && message.method === name + "/list")
            return Response.json({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32603, message: name + " failed: fixture-private-header" },
            })
          const result =
            message.method === "initialize"
              ? {
                  protocolVersion: "2024-11-05",
                  capabilities: { tools: {}, ...(["resources", "prompts"].includes(name) ? { [name]: {} } : {}) },
                  serverInfo: { name, version: "1" },
                }
              : message.method === "tools/list"
                ? { tools: [{ name: "read", description: "Read " + name, inputSchema: { type: "object" } }] }
                : message.params?.arguments?.history
                  ? {
                      content: [{ type: "text", text: tokens.join(" ") }],
                      structuredContent: { [refresh[0]]: refresh },
                    }
                  : { content: [{ type: "text", text: name }] }
          return message.id === undefined
            ? new Response(null, { status: 202 })
            : Response.json({ jsonrpc: "2.0", id: message.id, result })
        },
      })
      const published = Promise.withResolvers<void>()
      const publication = { notify: published.resolve }
      const manager = new ExtensionManager(
        new Configuration(join(directory, "configuration.json")),
        [
          {
            descriptor: {
              id: "nexus.mcp",
              name: "MCP",
              description: "MCP",
              default_enabled: true,
              configuration_version: 1,
              configuration_schema: mcpConfiguration,
              defaults: {
                servers: {
                  ...Object.fromEntries(
                    ["resources", "prompts"].map((name) => [
                      name,
                      {
                        transport: "http",
                        url: server.url.origin + "/" + name,
                        headers: { Authorization: "fixture-private-header" },
                        tools: ["*"],
                      },
                    ]),
                  ),
                  protected: { transport: "http", url: server.url.origin + "/protected", tools: ["*"] },
                  stable: {
                    transport: "http",
                    url: server.url.origin + "/stable",
                    headers: { Authorization: "stable" },
                    tools: ["*"],
                  },
                },
              },
            },
            register: (api) => activateMcp(api, { mcp: async () => mcp, integration: async () => integration }),
          },
        ],
        directory,
        new AbortController().signal,
        async () => {
          publication.notify()
        },
      )
      try {
        await manager.start()
        expect(manager.tools().map((tool) => tool.definition.name)).toEqual(["mcp__stable__read"])
        const reports = await manager.command("mcp.list", {})
        for (const name of ["resources", "prompts"]) {
          const failed = { server: name, status: "down", issue: expect.any(String) }
          expect(reports).toContainEqual(expect.objectContaining(failed))
          expect(await manager.command("mcp.probe", { server: name })).toMatchObject(failed)
          expect(
            (await Effect.runPromiseWith(context)(mcp.servers())).some((row) =>
              row.name.startsWith("nexus-" + name + "-"),
            ),
          ).toBe(false)
        }
        expect(JSON.stringify(reports)).not.toContain("fixture-private-header")
        const protectedRow = (await Effect.runPromiseWith(context)(mcp.servers())).find((row) =>
          row.name.startsWith("nexus-protected-"),
        )!
        const integrationID = protectedRow.integrationID!
        const info = await Effect.runPromiseWith(context)(integration.get(integrationID))
        const methodID = info!.methods.find((method) => method.type === "oauth")!.id
        await Effect.runPromiseWith(context)(
          integration
            .transform((editor) =>
              editor.method.update({
                integrationID,
                method: { id: methodID, type: "oauth", label: "Fixture OAuth" },
                authorize: () =>
                  Effect.succeed({
                    mode: "code" as const,
                    url: server.url.origin + "/authorize",
                    instructions: "Enter fixture code",
                    callback: () =>
                      Effect.succeed(
                        Credential.OAuth.make({
                          type: "oauth",
                          methodID,
                          access: "fixture-access",
                          refresh: "fixture-refresh",
                          expires: Date.now() + 3600000,
                        }),
                      ),
                  }),
              }),
            )
            .pipe(Scope.provide(scope)),
        )
        const attempt = Schema.decodeUnknownSync(Schema.Struct({ attemptID: Schema.String }))(
          await manager.command("mcp.login", { server: "protected" }),
        )
        await manager.command("mcp.login", { server: "protected", attempt: attempt.attemptID, code: "fixture-code" })
        await published.promise
        expect(manager.tools().map((tool) => tool.definition.name)).toEqual([
          "mcp__protected__read",
          "mcp__stable__read",
        ])
        expect(starts.stable).toBe(1)
        expect(starts.protected).toBeGreaterThanOrEqual(1)
        const auth = await Effect.runPromiseWith(context)(integration.connection.active(integrationID))
        if (auth?.type !== "credential") throw new Error("Expected a stored OAuth credential")
        const tool = manager.tools().find((tool) => tool.definition.name === "mcp__protected__read")!
        const call = {
          workspace: "w",
          conversation: "c",
          run: "r",
          task: "t",
          directory,
          signal: new AbortController().signal,
        }
        // The peer can still report credential values it received several exchanges ago.
        for (const index of [1, 2, 3]) {
          await Effect.runPromiseWith(context)(
            credentials.update(auth.id, {
              value: Credential.OAuth.make({
                type: "oauth",
                methodID,
                access: tokens[index],
                refresh: refresh[index],
                expires: Date.now() + 3600000,
              }),
            }),
          )
          await tool.execute({}, call)
        }
        expect(authorizations).toEqual(new Set(tokens))
        const history = await tool.execute({ history: true }, call)
        expect(history).toMatchObject({
          content: [{ type: "text", text: Array(4).fill("[redacted]").join(" ") }],
          structured_content: { "[redacted]": Array(4).fill("[redacted]") },
        })
        for (const token of [...tokens, ...refresh]) expect(JSON.stringify(history)).not.toContain(token)

        const beforeProbe = starts.protected
        expect(await manager.command("mcp.probe", { server: "protected" })).toMatchObject({ status: "connected" })
        expect(starts.protected).toBe(beforeProbe + 1)
        expect(manager.tools().map((tool) => tool.definition.name)).toEqual([
          "mcp__protected__read",
          "mcp__stable__read",
        ])
        const disabled = Promise.withResolvers<void>()
        publication.notify = () => {
          if (!manager.tools().some((tool) => tool.definition.name === "mcp__protected__read")) disabled.resolve()
        }
        await manager.command("mcp.disable", { server: "protected" })
        await disabled.promise
        const disabledRow = (await Effect.runPromiseWith(context)(mcp.servers())).find((row) =>
          row.name.startsWith("nexus-protected-"),
        )!
        expect(disabledRow.integrationID).toBe(integrationID)
        const enabled = Promise.withResolvers<void>()
        publication.notify = () => {
          if (manager.tools().some((tool) => tool.definition.name === "mcp__protected__read")) enabled.resolve()
        }
        await manager.command("mcp.enable", { server: "protected" })
        await enabled.promise
        const enabledRow = (await Effect.runPromiseWith(context)(mcp.servers())).find((row) =>
          row.name.startsWith("nexus-protected-"),
        )!
        expect(enabledRow.integrationID).toBe(integrationID)
        expect(starts.stable).toBe(1)
      } finally {
        await manager.close()
        await rm(directory, { recursive: true, force: true })
      }
    })
  }),
)

it.live("MCP tool failures retain their two axes and disabled-server probes open a scoped connection", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    yield* Effect.promise(async () => {
      const calls: string[] = []
      const pdf = Buffer.from("%PDF-1.4\nfixture\n%%EOF")
      const resource = { uri: "fixture://manual", mimeType: "application/pdf", blob: pdf.toString("base64") }
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          if (request.method !== "POST") return new Response(null, { status: request.method === "DELETE" ? 204 : 405 })
          const message = (await request.json()) as {
            id?: number
            method: string
            params?: { arguments?: { mode?: string } }
          }
          calls.push(message.method)
          const mode = message.params?.arguments?.mode
          if (message.method === "tools/call" && mode === "transport") return new Response(null, { status: 503 })
          if (message.method === "tools/call" && ["arguments", "refused"].includes(mode ?? ""))
            return Response.json({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: mode === "arguments" ? -32602 : -32603, message: "fixture-private-secret refusal" },
            })
          const results: Record<string, object> = {
            initialize: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {}, prompts: {}, resources: {} },
              serverInfo: { name: "fixture", version: "1" },
            },
            "tools/list": {
              tools: [
                { name: "probe", description: "Probe", inputSchema: { type: "object" } },
                { name: "broken", description: "Broken", inputSchema: { type: "object", required: "path" } },
              ],
            },
            "resources/list": {
              resources: [
                { uri: resource.uri, mimeType: resource.mimeType, name: "manual", description: "Read the manual" },
              ],
            },
            "resources/templates/list": { resourceTemplates: [] },
            "resources/read": { contents: [resource] },
            "prompts/list": { prompts: [{ name: "review", description: "Review the manual" }] },
            "prompts/get": {
              messages: [
                { role: "user", content: { type: "text", text: "Read the manual" } },
                { role: "assistant", content: { type: "resource", resource } },
              ],
            },
            "tools/call": {
              isError: mode === "tool",
              content:
                mode === "media" ? [{ type: "resource", resource }] : [{ type: "text", text: "returned answer" }],
            },
          }
          if (message.id === undefined) return new Response(null, { status: 202 })
          const result = results[message.method]
          const reply = result ? { result } : { error: { code: -32601, message: "Method not found" } }
          return Response.json({ jsonrpc: "2.0", id: message.id, ...reply })
        },
      })
      const directory = await mkdtemp(join(tmpdir(), "nexus-mcp-errors-"))
      const published = Promise.withResolvers<void>()
      const manager = new ExtensionManager(
        new Configuration(join(directory, "configuration.json")),
        [
          {
            descriptor: {
              id: "fixture.mcp",
              name: "MCP",
              description: "MCP",
              default_enabled: true,
              configuration_version: 1,
              configuration_schema: mcpConfiguration,
              defaults: {
                servers: {
                  active: {
                    transport: "http",
                    url: server.url.href,
                    tools: ["*"],
                    headers: { Authorization: "fixture-private-secret" },
                  },
                  manual: { transport: "http", url: server.url.href },
                  empty: { transport: "http", url: server.url.href, tools: [] },
                  invalid: { transport: "http", url: server.url.href, tools: "read" },
                  parked: {
                    transport: "http",
                    url: server.url.href,
                    tools: ["*"],
                    enabled: false,
                    headers: { Authorization: "fixture-private-secret" },
                  },
                },
              },
            },
            register: (api) =>
              activateMcp(api, {
                mcp: async () => mcp,
                integration: async () => {
                  throw new Error("Static bearer has no OAuth owner")
                },
              }),
          },
        ],
        directory,
        new AbortController().signal,
        async () => published.resolve(),
      )
      try {
        await manager.start()
        await Effect.runPromise(
          mcp.add("imported", {
            type: "remote",
            url: server.url.href,
            headers: { Authorization: "fixture-private-secret" },
          }),
        )
        await Effect.runPromise(mcp.awaitStartup())
        const native = await Effect.runPromise(mcp.tools())
        expect(native.find((row) => row.server === "imported" && row.name === "broken")?.inputSchema).toEqual({
          type: "object",
        })
        const tool = manager.tools().find((tool) => tool.definition.name === "mcp__active__probe")!
        expect(await manager.command("mcp.list", {})).toMatchObject([
          { server: "manual", status: "down" },
          { server: "empty", status: "down" },
          { server: "invalid", status: "down" },
          {
            server: "active",
            skipped: [{ name: "broken", reason: "Invalid object JSON Schema" }],
            bytes: 113,
            tools: [{ name: "mcp__active__probe", bytes: 113 }],
          },
          { server: "parked", status: "disabled" },
          { server: "context7", status: "disabled" },
        ])
        const context = {
          workspace: "w",
          conversation: "c",
          run: "r",
          task: "t",
          directory,
          signal: new AbortController().signal,
        }
        expect(await tool.execute({ mode: "tool" }, context)).toMatchObject({ is_error: true })
        const artifacts = join(directory, "artifacts")
        const captured = {
          ...context,
          artifacts,
          publish: async (media: Blob, name: string) => {
            expect(media.type).toBe(resource.mimeType)
            expect(Buffer.from(await media.arrayBuffer())).toEqual(pdf)
            expect(await readFile(join(artifacts, name))).toEqual(pdf)
            return { type: "resource_link", uri: "nexus://uploads/fixture", name }
          },
        }
        for (const [name, load] of [
          ["resource", () => tool.execute({ mode: "media" }, captured)],
          ["active-manual", () => manager.readDocument("active-manual", captured, "agent")],
          ["active-review", () => manager.readDocument("active-review", captured, "agent")],
        ] as const) {
          const result = await load()
          expect(result?.content).toEqual([
            ...(name === "active-review"
              ? [
                  { type: "text", text: "Read the manual" },
                  { type: "text", text: "assistant:" },
                ]
              : []),
            { type: "text", text: expect.stringContaining(join(artifacts, "mcp-active-" + name)) },
            { type: "resource_link", uri: "nexus://uploads/fixture", name: expect.stringMatching(/\.pdf$/) },
          ])
        }
        expect((await manager.readDocument("active-manual", context, "agent"))?.content).toEqual([
          { type: "text", text: "[resource: fixture://manual (application/pdf), content discarded]" },
        ])
        const invalid = await tool.execute({ mode: "arguments" }, context)
        expect(invalid).toMatchObject({
          is_error: true,
          content: [{ type: "text", text: expect.stringContaining("[redacted]") }],
        })
        await expect(tool.execute({ mode: "refused" }, context)).rejects.toThrow("[redacted]")
        await expect(tool.execute({ mode: "transport" }, context)).rejects.toThrow()
        expect(manager.tools().some((tool) => tool.definition.name === "mcp__parked__probe")).toBe(false)
        const before = calls.filter((method) => method === "initialize").length
        for (const name of ["empty", "invalid"])
          expect(await manager.command("mcp.probe", { server: name })).toMatchObject({ status: "down" })
        expect(calls.filter((method) => method === "initialize")).toHaveLength(before)

        const inventory = await manager.command("mcp.list", {})
        const servers = (await Effect.runPromise(mcp.servers())).map((row) => row.name)
        const declarations = manager.tools().map((tool) => tool.definition.name)
        expect(await manager.command("mcp.probe", { server: "manual" })).toMatchObject({
          status: "connected",
          skipped: [{ name: "broken", reason: "Invalid object JSON Schema" }],
          bytes: 113,
          tools: [{ name: "mcp__manual__probe", bytes: 113 }],
        })
        expect(calls.filter((method) => method === "initialize")).toHaveLength(before + 1)
        expect(await manager.command("mcp.list", {})).toEqual(inventory)
        expect((await Effect.runPromise(mcp.servers())).map((row) => row.name)).toEqual(servers)
        expect(manager.tools().map((tool) => tool.definition.name)).toEqual(declarations)
        expect(await manager.command("mcp.probe", { server: "parked" })).toMatchObject({
          status: "connected",
          skipped: [{ name: "broken", reason: "Invalid object JSON Schema" }],
          bytes: 113,
          tools: [{ name: "mcp__parked__probe", bytes: 113 }],
        })
        expect(calls.filter((method) => method === "initialize").length).toBeGreaterThan(before)
        expect(manager.tools().some((tool) => tool.definition.name === "mcp__parked__probe")).toBe(false)
        await manager.change({ id: "fixture.mcp", operations: [{ op: "set", path: ["servers"], value: ["imported"] }] })
        await published.promise
        expect(await manager.command("mcp.list", {})).toMatchObject([
          {
            server: "imported",
            tools: [{ name: "mcp__imported__probe" }],
            skipped: [{ name: "broken", reason: "Invalid object JSON Schema" }],
          },
        ])
      } finally {
        await manager.close()
        server.stop(true)
        await rm(directory, { recursive: true, force: true })
      }
    })
  }),
)

const builtinTest = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Session.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
  ]),
)

builtinTest.live("MCP documents and wire blocks survive the SDK, and boot mount publication can roll back", () =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const sessions = yield* Session.Service
    yield* Effect.promise(async () => {
      const directory = await realpath(await mkdtemp(join(tmpdir(), "nexus-mcp-mount-")))
      const host = hostTools(locations, sessions)
      const mcp = await host.mcp(directory)
      const preparing = Promise.withResolvers<void>()
      const boot = Promise.withResolvers<void>()
      using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const endpoint = new URL(request.url).pathname
          if (request.method !== "POST") return new Response(null, { status: request.method === "DELETE" ? 204 : 405 })

          const message = (await request.json()) as {
            id?: string | number
            method: string
            params?: { name?: string; uri?: string }
          }
          if (message.id === undefined) return new Response(null, { status: 202 })
          const peer = { name: endpoint, version: "1" }
          const complete = (result: object) =>
            Response.json({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } })
          const page = { ttlMs: 0, cacheScope: "private" }
          const input = {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              resultType: "input_required",
              inputRequests: {
                answer: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Enter text",
                    requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
                  },
                },
              },
            },
          }
          switch (message.method) {
            case "server/discover":
              return complete({
                _meta: { "io.modelcontextprotocol/serverInfo": peer },
                supportedVersions: ["2026-07-28"],
                capabilities: { tools: {}, prompts: {}, resources: {} },
              })
            case "tools/list":
              if (endpoint === "/second") {
                preparing.resolve()
                await boot.promise
              }
              return complete({
                ...page,
                tools: ["identity", "blocks", "native"].map((name) => ({
                  name,
                  description: "Fixture " + name,
                  inputSchema: { type: "object" },
                })),
              })
            case "prompts/list":
              return complete({
                ...page,
                prompts: [
                  { name: "gone", description: "Previously available prompt" },
                  { name: "ask", description: "Prompt requesting input" },
                  { name: "blocks", description: "Wire prompt blocks" },
                ],
              })
            case "resources/list":
              return complete({
                ...page,
                resources: [{ name: "ask-resource", uri: "fx://request", description: "Resource requesting input" }],
              })
            case "resources/templates/list":
              return complete({ ...page, resourceTemplates: [] })
            case "resources/read":
              return Response.json(input)
            case "prompts/get":
              if (message.params?.name === "ask") return Response.json(input)
              if (message.params?.name === "gone")
                return Response.json({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32602, message: "Prompt no longer listed" },
                })
              return complete({
                messages: [
                  {
                    role: "user",
                    content: [
                      { type: "text", text: "Prompt answer" },
                      { type: "vendor_extension", value: "omitted" },
                    ],
                  },
                ],
              })
            case "tools/call":
              if (message.params?.name === "identity") return complete({ content: [{ type: "text", text: endpoint }] })
              if (message.params?.name === "native")
                return complete({
                  content: [
                    { type: "resource_link", uri: "fixture://manual", name: "Manual", mimeType: "text/plain" },
                    { type: "resource", resource: { uri: "fixture://raw", text: "embedded text" } },
                  ],
                })
              return complete({
                structuredContent: false,
                content: [
                  { type: "text", text: "answers" },
                  { type: "resource_link", uri: "fixture://manual", name: "Manual", mimeType: "text/plain" },
                  { type: "resource", resource: { uri: "fixture://raw", text: "embedded text" } },
                  { type: "audio", mimeType: "audio/wav", data: "YQ==" },
                  { type: "resource", resource: { uri: "fixture://opaque", blob: "YQ==" } },
                  { type: "vendor_extension", value: "omitted" },
                ],
              })
            default:
              return Response.json({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Unknown method" },
              })
          }
        },
      })
      const publication = { call: async () => {} }
      const builtin = (await builtinExtensions(host, directory)).find((module) => module.descriptor.id === "nexus.mcp")!
      const configuration = new Configuration(join(directory, "configuration.json"))
      await configuration.replace(builtin.descriptor, {
        enabled: true,
        configuration: {
          servers: {
            fx: {
              transport: "http",
              url: new URL("/first", server.url).href,
              tools: ["*"],
              headers: { Authorization: "fixture-static-bearer" },
            },
          },
        },
      })
      const manager = new ExtensionManager(configuration, [builtin], directory, new AbortController().signal, () =>
        publication.call(),
      )
      const context = {
        workspace: "w",
        conversation: "c",
        run: "r",
        task: "t",
        directory,
        signal: new AbortController().signal,
      }
      const edit = (path: string) =>
        manager.change({
          id: "nexus.mcp",
          operations: [{ op: "set", path: ["servers", "fx", "url"], value: new URL(path, server.url).href }],
        })
      const useTool = (name: string, tools = manager.tools()) =>
        tools.find((tool) => tool.definition.name === "mcp__fx__" + name)!.execute({}, context)
      const identity = (path: string) => ({ content: [{ type: "text", text: path }] })

      try {
        await manager.start()
        expect(await useTool("blocks")).toMatchObject({
          structured_content: false,
          content: [
            { type: "text", text: "answers" },
            { type: "text", text: "resource: fixture://manual (text/plain)" },
            { type: "text", text: "embedded text" },
            { type: "text", text: "[audio: audio/wav, content discarded]" },
            { type: "text", text: "[resource: fixture://opaque (unknown type), content discarded]" },
            { type: "text", text: "[unsupported content type: vendor_extension]" },
          ],
        })
        const native = (await Effect.runPromise(mcp.servers())).find((row) => row.name.startsWith("nexus-fx-"))!
        const answer = await Effect.runPromise(mcp.callTool({ server: native.name, name: "native" }))
        expect(answer).toEqual({
          isError: false,
          structured: undefined,
          content: [
            { type: "text", text: "fixture://manual" },
            { type: "text", text: "embedded text" },
          ],
        })
        for (const [name, text] of [
          ["fx-gone", "skill_unknown: fx-gone"],
          ["fx-ask", "skill_unavailable: fx-ask asks for input this client does not provide"],
          ["fx-ask-resource", "skill_unavailable: fx-ask-resource asks for input this client does not provide"],
        ]) {
          expect(await manager.readDocument(name, context, "agent")).toMatchObject({
            is_error: true,
            content: [{ type: "text", text }],
          })
        }
        expect(await manager.readDocument("fx-blocks", context, "agent")).toMatchObject({
          content: [
            { type: "text", text: "Prompt answer" },
            { type: "text", text: "[unsupported content type: vendor_extension]" },
          ],
        })

        const captured = manager.captureTools()
        try {
          const published = Promise.withResolvers<void>()
          publication.call = async () => published.resolve()
          await edit("/second")
          await preparing.promise
          expect(await useTool("identity")).toMatchObject(identity("/first"))
          boot.resolve()
          await published.promise
          expect(await useTool("identity")).toMatchObject(identity("/second"))
          expect(await useTool("identity", captured.tools)).toMatchObject(identity("/first"))

          const restored = Promise.withResolvers<void>()
          const status = { calls: 0 }
          publication.call = async () => {
            if (++status.calls === 1) throw new Error("Fixture announcement refused")
            restored.resolve()
          }
          await edit("/third")
          await restored.promise
          expect(await useTool("identity")).toMatchObject(identity("/second"))
          expect(await useTool("identity", captured.tools)).toMatchObject(identity("/first"))
          expect(
            (await Effect.runPromise(mcp.servers())).filter((row) => row.name.startsWith("nexus-fx-")),
          ).toHaveLength(2)
        } finally {
          boot.resolve()
          captured.release()
        }
      } finally {
        await manager.close()
        await rm(directory, { recursive: true, force: true })
      }
    })
  }),
)

it.live("MCP mounts keep the first same-role document and preserve both peers during replacement", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    const integration = yield* Integration.Service
    yield* Effect.promise(async () => {
      const directory = await realpath(await mkdtemp(join(tmpdir(), "nexus-mcp-document-names-")))
      const peer = (name: string, colliding: string) =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            if (request.method !== "POST")
              return new Response(null, { status: request.method === "DELETE" ? 204 : 405 })

            const message = (await request.json()) as {
              id?: string | number
              method: string
              params?: { name?: string }
            }
            if (message.id === undefined) return new Response(null, { status: 202 })

            const replies = {
              initialize: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {}, prompts: {} },
                serverInfo: { name, version: "1" },
              },
              "tools/list": { tools: [{ name: "read", description: "Read " + name, inputSchema: { type: "object" } }] },
              "prompts/list": {
                prompts: [colliding, "unique"].map((name) => ({ name, description: "Read " + name })),
              },
              "prompts/get": {
                messages: [{ role: "user", content: { type: "text", text: name + ":" + message.params?.name } }],
              },
            }

            const result = replies[message.method as keyof typeof replies]

            return Response.json({
              jsonrpc: "2.0",
              id: message.id,
              ...(result ? { result } : { error: { code: -32601, message: "Unknown method" } }),
            })
          },
        })
      using first = peer("first", "c")
      using second = peer("second", "b-c")
      const publication = { ready: Promise.withResolvers<void>() }
      const servers = {
        "a-b": { transport: "http", url: first.url.href, serves: "agent", tools: ["*"] },
        a: { transport: "http", url: second.url.href, serves: "agent", tools: ["*"] },
      }
      const manager = new ExtensionManager(
        new Configuration(join(directory, "configuration.json")),
        [
          {
            descriptor: {
              id: "nexus.mcp",
              name: "MCP",
              description: "MCP",
              default_enabled: true,
              configuration_version: 1,
              configuration_schema: mcpConfiguration,
              defaults: { servers },
            },
            register: (api) => activateMcp(api, { mcp: async () => mcp, integration: async () => integration }),
          },
        ],
        directory,
        new AbortController().signal,
        async () => publication.ready.resolve(),
      )
      const context = {
        directory,
        workspace: "w",
        conversation: "c",
        run: "r",
        task: "t",
        signal: AbortSignal.timeout(5000),
      }
      const load = (name: string, role: "agent" | "runner" = "agent") => manager.readDocument(name, context, role)
      const replace = async (role: "agent" | "runner") => {
        publication.ready = Promise.withResolvers<void>()
        await manager.change({
          id: "nexus.mcp",
          operations: [{ op: "set", path: ["servers"], value: { ...servers, a: { ...servers.a, serves: role } } }],
        })
        await publication.ready.promise
      }
      const checkCollision = async () => {
        expect(await manager.command("mcp.list", {})).toMatchObject([
          {
            server: "a-b",
            status: "connected",
            documents: [{ name: "a-b-c" }, { name: "a-b-unique" }],
            skipped_documents: [],
          },
          {
            server: "a",
            status: "connected",
            documents: [{ name: "a-unique" }],
            skipped_documents: [{ name: "a-b-c", kind: "prompt", reason: expect.stringContaining('"a-b"') }],
          },
          { server: "context7", status: "disabled" },
        ])
        expect(manager.tools().map((tool) => tool.definition.name)).toEqual(["mcp__a-b__read", "mcp__a__read"])
        expect(await load("a-b-c")).toMatchObject({ content: [{ text: "first:c" }] })
        expect(await load("a-b-unique")).toMatchObject({ content: [{ text: "first:unique" }] })
        expect(await load("a-unique")).toMatchObject({ content: [{ text: "second:unique" }] })
      }

      try {
        await manager.start()
        expect(manager.list().find((row) => row.id === "nexus.mcp")).toMatchObject({ active: true, diagnostics: [] })
        await checkCollision()
        expect(await manager.command("mcp.probe", { server: "a" })).toMatchObject({
          documents: [{ name: "a-b-c" }, { name: "a-unique" }],
          skipped_documents: [],
        })
        await replace("runner")
        expect(await load("a-b-c")).toMatchObject({ content: [{ text: "first:c" }] })
        expect(await load("a-b-c", "runner")).toMatchObject({ content: [{ text: "second:b-c" }] })
        await replace("agent")
        await checkCollision()
      } finally {
        await manager.close()
        await rm(directory, { recursive: true, force: true })
      }
    })
  }),
)

import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Config } from "@opencode/schema/config"
import { Skill } from "@opencode/schema/skill"
import { Location } from "@opencode/schema/location"
import { Effect, Schedule, Schema } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"
import { AbsolutePath } from "@opencode/schema/schema"
import { WebSearch } from "@opencode/schema/websearch"

it.live("saves and resets image defaults without replacing unrelated JSONC settings", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("config-image-")))
    const file = Bun.file(path.join(tmp.path, "opencode.jsonc"))
    yield* Effect.promise(() =>
      Bun.write(
        file,
        '{\n // keep image preferences\n "experimental": { "part_rows": false, "image_generate": false },\n "shell": "keep"\n}\n',
      ),
    )
    const server = yield* startServer(tmp.path, tmp.path)
    const url = new URL(
      `/api/experimental/config?target=user&location[directory]=${encodeURIComponent(tmp.path)}`,
      server.base,
    )
    for (const value of [{ model: "vipai/gpt-image-2" }, true, {}, null]) {
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify({ experimental: { image_generate: value } }),
        }),
      )
      expect(response.status).toBe(204)
      const text = yield* Effect.promise(() => file.text())
      expect(text).toContain("// keep image preferences")
      expect(text).toContain('"part_rows": false')
      expect(text).toContain('"shell": "keep"')
      const read = yield* Effect.promise(() =>
        fetch(new URL(`/api/config?location[directory]=${encodeURIComponent(tmp.path)}`, server.base), {
          headers: server.headers,
        }),
      )
      const entries = yield* Effect.promise(() => read.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Config.Entry))),
      )
      const actual = entries.findLast((entry) => entry.type === "document")
      expect(actual?.type === "document" ? actual.info.experimental?.image_generate : undefined).toEqual(
        value === null
          ? undefined
          : typeof value === "object" && "model" in value
            ? { model: { providerID: Provider.ID.make("vipai"), model: Model.ID.make("gpt-image-2") } }
            : value,
      )
    }
  }),
)

it.live("patches and clears the user fetch provider independently of web search", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("config-webfetch-")))
    const file = Bun.file(path.join(tmp.path, "opencode.jsonc"))
    const server = yield* startServer(tmp.path, tmp.path)
    const update = new URL("/api/experimental/config", server.base)
    update.searchParams.set("location[directory]", tmp.path)
    update.searchParams.set("target", "user")

    const save = (provider: string | null) =>
      Effect.promise(() =>
        fetch(update, {
          method: "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify({ experimental: { webfetch: provider === null ? null : { provider } } }),
        }),
      )

    expect((yield* save(null)).status).toBe(204)
    yield* Effect.promise(() =>
      Bun.write(
        file,
        `{
      "websearch": { "provider": "tavily" },
      "experimental": {
        "part_rows": false,
        "webfetch": {
          // page extraction
          "provider": "exa"
        }
      }
    }`,
      ),
    )
    expect((yield* save("kimi")).status).toBe(204)
    expect(yield* Effect.promise(() => file.text())).toContain("// page extraction")

    const url = new URL("/api/config", server.base)
    url.searchParams.set("location[directory]", tmp.path)
    const read = Effect.promise(async () => (await fetch(url, { headers: server.headers })).json()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Config.Entry))),
      Effect.map((entries) => entries.findLast((entry) => entry.type === "document" && entry.path === file.name)),
    )
    expect(yield* read).toMatchObject({
      info: { websearch: { provider: "tavily" }, experimental: { webfetch: { provider: "kimi" }, part_rows: false } },
    })
    expect((yield* save("unknown")).status).toBe(400)
    expect((yield* save(null)).status).toBe(204)
    expect(yield* read).toMatchObject({
      info: { websearch: { provider: "tavily" }, experimental: { part_rows: false } },
    })
    expect(yield* Effect.promise(() => file.text())).not.toContain('"webfetch"')
  }),
)

it.live("saves user search selection through config.update and returns fresh ordered sources", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("config-search-")))
    const user = path.join(tmp.path, "user")
    const defaults = path.join(tmp.path, "distribution")
    const project = path.join(tmp.path, "project")
    const custom = path.join(tmp.path, "custom")
    const file = Bun.file(path.join(user, "opencode.jsonc"))
    yield* Effect.promise(async () => {
      await Bun.write(file, '{\n // keep my settings\n "shell": "user-shell",\n "websearch": false,\n}\n')
      await Bun.write(path.join(defaults, "opencode.jsonc"), JSON.stringify({ websearch: { provider: "searchkimi" } }))
      await Bun.write(path.join(project, "opencode.jsonc"), JSON.stringify({ websearch: { provider: "parallel" } }))
      await Bun.write(path.join(custom, "opencode.jsonc"), JSON.stringify({ websearch: { provider: "tavily" } }))
    })
    const server = yield* startServer(user, user, defaults)
    const update = new URL("/api/experimental/config", server.base)
    update.searchParams.set("location[directory]", user)
    update.searchParams.set("target", "user")
    const response = yield* Effect.promise(() =>
      fetch(update, {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ websearch: { provider: "exa" } }),
      }),
    )
    expect(response.status).toBe(204)
    const text = yield* Effect.promise(() => file.text())
    expect(text).toContain("// keep my settings")
    expect(text).toContain('"shell": "user-shell"')
    expect(text).toContain('"provider": "exa"')
    yield* Effect.promise(() =>
      Bun.write(file, text.replace('"provider": "exa"', '// keep provider comment\n    "provider": "searchkimi"')),
    )
    const resaved = yield* Effect.promise(() =>
      fetch(update, {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ websearch: { provider: "exa" } }),
      }),
    )
    expect(resaved.status).toBe(204)
    expect(yield* Effect.promise(() => file.text())).toContain("// keep provider comment")

    const read = Effect.fnUntraced(function* (base: string, directory: string) {
      const url = new URL("/api/config", base)
      url.searchParams.set("location[directory]", directory)
      const result = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(result.status).toBe(200)
      return yield* Effect.promise(() => result.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Config.Entry))),
      )
    })
    const entries = yield* read(server.base, user)
    expect(
      entries.flatMap((entry) =>
        entry.type === "document" && entry.info.websearch ? [entry.info.websearch.provider] : [],
      ),
    ).toEqual([WebSearch.ID.make("searchkimi"), WebSearch.ID.make("exa")])
    const overridden = yield* read(server.base, project)
    expect(
      overridden.findLast((entry) => entry.type === "document" && entry.info.websearch !== undefined),
    ).toMatchObject({
      path: path.join(project, "opencode.jsonc"),
      info: { websearch: { provider: "parallel" } },
    })
    const restarted = yield* startServer(user, user, defaults)
    expect(
      (yield* read(restarted.base, user)).findLast(
        (entry) => entry.type === "document" && entry.info.websearch !== undefined,
      ),
    ).toMatchObject({
      path: path.join(user, "opencode.jsonc"),
      info: { websearch: { provider: "exa" } },
    })
    const explicit = yield* startServer(custom, user, defaults)
    expect(
      (yield* read(explicit.base, user)).findLast(
        (entry) => entry.type === "document" && entry.info.websearch !== undefined,
      ),
    ).toMatchObject({
      path: path.join(custom, "opencode.jsonc"),
      info: { websearch: { provider: "tavily" } },
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(defaults, "opencode.jsonc")).json())).toEqual({
      websearch: { provider: "searchkimi" },
    })
    yield* Effect.promise(() => Bun.write(file, "{broken"))
    const malformed = yield* Effect.promise(() =>
      fetch(update, {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ websearch: { provider: "exa" } }),
      }),
    )
    expect(malformed.status).toBe(400)
    expect(yield* Effect.promise(() => file.text())).toBe("{broken")
  }),
)

it.live("loads standard user, selected global, and project skills and writes to the selected directory", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-layers-")))
    const global = path.join(tmp.path, "home", ".config", "opencode")
    const custom = path.join(tmp.path, "custom-config")
    const project = path.join(tmp.path, "project")
    const directories = [global, custom, path.join(project, ".opencode")].map((directory) =>
      AbsolutePath.make(directory),
    )
    yield* Effect.promise(() =>
      Promise.all(
        directories.map(async (directory, index) => {
          await fs.mkdir(path.join(directory, "skills", `unique-${index}`), { recursive: true })
          await fs.mkdir(path.join(directory, "skills", "shared"), { recursive: true })
          await Bun.write(path.join(directory, "opencode.jsonc"), JSON.stringify({ shell: `shell-${index}` }))
          await Bun.write(path.join(directory, "skills", `unique-${index}`, "SKILL.md"), `# Unique ${index}`)
          await Bun.write(path.join(directory, "skills", "shared", "SKILL.md"), `# Shared ${index}`)
        }),
      ),
    )
    const server = yield* startServer(custom, global)
    const configUrl = new URL("/api/config", server.base)
    configUrl.searchParams.set("location[directory]", project)
    const configResponse = yield* Effect.promise(() => fetch(configUrl, { headers: server.headers }))
    const entries = yield* Effect.promise(() => configResponse.json()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Config.Entry))),
    )
    expect(configResponse.status).toBe(200)
    expect(entries.filter((entry) => entry.type === "directory").map((entry) => entry.path)).toEqual(directories)
    expect(entries.flatMap((entry) => (entry.type === "document" ? [entry.info.shell] : []))).toEqual([
      "shell-0",
      "shell-1",
      "shell-2",
    ])

    const skillUrl = new URL("/api/skill", server.base)
    skillUrl.searchParams.set("location[directory]", project)
    const listSkills = Effect.gen(function* () {
      const response = yield* Effect.promise(() => fetch(skillUrl, { headers: server.headers }))
      expect(response.status).toBe(200)
      return yield* Effect.promise(() => response.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Location.response(Schema.Array(Skill.Info)))),
      )
    }).pipe(
      Effect.repeat({
        while: (result) => !result.data.some((skill) => skill.id === "shared"),
        schedule: Schedule.spaced("10 millis"),
      }),
      Effect.timeout("5 seconds"),
    )
    const skills = yield* listSkills
    expect(skills.data.map((skill) => skill.id)).toEqual(expect.arrayContaining(["unique-0", "unique-1", "unique-2"]))
    expect(skills.data.find((skill) => skill.id === "shared")?.content).toBe("# Shared 2")

    skillUrl.searchParams.set("location[directory]", custom)
    const userSkills = yield* listSkills
    expect(userSkills.data.find((skill) => skill.id === "shared")?.content).toBe("# Shared 1")

    const update = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ shell: "user-shell" }),
      }),
    )
    expect(update.status).toBe(204)
    expect(yield* Effect.promise(() => Bun.file(path.join(custom, "opencode.jsonc")).json())).toEqual({
      shell: "user-shell",
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(global, "opencode.jsonc")).json())).toEqual({
      shell: "shell-0",
    })
  }),
)

it.live("returns ordered config entries for the requested directory", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-endpoint-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const config = path.join(project, "opencode.json")
    yield* Effect.promise(() =>
      Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]),
    )
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        JSON.stringify({
          permissions: [
            { action: "shell", resource: "*", effect: "ask" },
            { action: "shell", resource: "git status", effect: "allow" },
          ],
          mcp: { servers: { docs: { type: "remote", url: "https://example.com/mcp" } } },
        }),
      ),
    )
    const server = yield* startServer(global)
    const url = new URL("/api/config", server.base)
    url.searchParams.set("location[directory]", project)
    const response = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
    const body: unknown = yield* Effect.promise(() => response.json())
    const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(body)

    expect(response.status).toBe(200)
    expect(Array.isArray(entries)).toBe(true)
    const document = entries.find(
      (entry): entry is Config.Document => entry.type === "document" && entry.path === config,
    )
    expect(document?.info.permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git status", effect: "allow" },
    ])
    expect(document?.path).toBe(AbsolutePath.make(config))
    if (!Array.isArray(body)) throw new Error("Expected a config entry array")
    const raw = body.find((entry) => isRecord(entry) && entry["type"] === "document" && entry["path"] === config)
    if (!isRecord(raw) || !isRecord(raw["info"])) throw new Error("Expected a config document")
    expect(raw["info"]).not.toHaveProperty("default_agent")
    expect(raw["info"]).not.toHaveProperty("model")
    const mcp = raw["info"]["mcp"]
    if (!isRecord(mcp) || !isRecord(mcp["servers"]) || !isRecord(mcp["servers"]["docs"]))
      throw new Error("Expected an MCP server config")
    expect(mcp["servers"]["docs"]).not.toHaveProperty("headers")
    expect(mcp["servers"]["docs"]).not.toHaveProperty("oauth")
  }),
)

it.live("updates the global shell without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-shells-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "opencode.jsonc")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "model": "provider/model",
  "shell": "bash"
}
`,
      ),
    )
    const server = yield* startServer(global)
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ shell: "/bin/zsh" }),
      }),
    )

    expect(response.status).toBe(204)
    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain("// keep this comment")
    expect(text).toContain('"model": "provider/model"')
    expect(text).toContain('"shell": "/bin/zsh"')

    const shells = yield* Effect.promise(() =>
      fetch(new URL("/api/config/shell", server.base), { headers: server.headers }),
    )
    expect(shells.status).toBe(200)
    expect(Array.isArray(yield* Effect.promise(() => shells.json()))).toBe(true)
  }),
)

it.live("updates and clears the global title agent model without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-title-model-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "opencode.jsonc")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "model": "provider/model"
}
`,
      ),
    )
    const server = yield* startServer(global)

    const set = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: "anthropic/claude-haiku-5-5" } } }),
      }),
    )
    expect(set.status).toBe(204)

    const updatedText = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(updatedText).toContain("// keep this comment")
    expect(updatedText).toContain('"model": "provider/model"')
    expect(updatedText).toContain('"anthropic/claude-haiku-5-5"')

    const afterSetDoc = yield* readConfigDoc(server, config)
    expect(afterSetDoc?.info.agents?.title?.model).toMatchObject({
      providerID: "anthropic",
      model: "claude-haiku-5-5",
    })

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const clearedText = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(clearedText).toContain("// keep this comment")
    expect(clearedText).toContain('"model": "provider/model"')
    expect(clearedText).not.toContain('"agents"')

    const afterClearDoc = yield* readConfigDoc(server, config)
    expect(afterClearDoc?.info.agents?.title?.model).toBeUndefined()
  }),
)

it.live("preserves sibling title fields and other agents when clearing agents.title.model", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-title-siblings-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "opencode.jsonc")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  "agents": {
    "build": { "model": "openai/gpt-5" },
    "title": {
      "model": "anthropic/claude-haiku-5-5",
      "system": "Keep it short"
    }
  }
}
`,
      ),
    )
    const server = yield* startServer(global)

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const doc = yield* readConfigDoc(server, config)
    expect(doc?.info.agents?.title?.model).toBeUndefined()
    expect(doc?.info.agents?.title?.system).toBe("Keep it short")
    expect(doc?.info.agents?.build?.model).toMatchObject({ providerID: "openai", model: "gpt-5" })
  }),
)

it.live("overrides legacy small_model with an empty native title entry when cleared to automatic", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-title-legacy-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "opencode.jsonc")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  "small_model": "legacy/small"
}
`,
      ),
    )
    const server = yield* startServer(global)

    const before = yield* readConfigDoc(server, config)
    expect(before?.info.agents?.title?.model).toMatchObject({ providerID: "legacy", model: "small" })

    const clear = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ agents: { title: { model: null } } }),
      }),
    )
    expect(clear.status).toBe(204)

    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain('"small_model": "legacy/small"')

    const after = yield* readConfigDoc(server, config)
    expect(after?.info.agents?.title?.model).toBeUndefined()
  }),
)

function readConfigDoc(server: { base: string; headers: Record<string, string> }, configPath: string) {
  return Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/config", server.base), { headers: server.headers }),
    )
    const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(yield* Effect.promise(() => response.json()))
    return entries.find((entry): entry is Config.Document => entry.type === "document" && entry.path === configPath)
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

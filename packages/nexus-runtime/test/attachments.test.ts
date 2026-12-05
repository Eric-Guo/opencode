import { expect, test } from "bun:test"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Session } from "@opencode/core/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { offlineModels } from "../../core/test/fixture/models"
import { testEffect } from "../../core/test/lib/effect"
import { hostTools } from "../src/host"
import { NexusExecutor } from "../src/executor"
import { webFetch } from "../src/web"
import { runClaim } from "../src/runner"
import { AcpClient } from "../src/acp"
import { acpFixture } from "./fixture/acp"
import { executorFixture } from "./fixture/executor"

test("delegation forwards ordered PDFs from the claim and captures only attachment metadata", async () => {
  const fixture = await executorFixture()
  const peer = await acpFixture()
  const client = new AcpClient(
    { pdf: peer.row({ env: { EMBEDDED_CONTEXT: "1" } }), plain: peer.row() },
    { storage: peer.storage },
  )
  const first = crypto.randomUUID()
  const second = crypto.randomUUID()
  const bytes = [Buffer.from("%PDF-1.7\nfirst\n"), Buffer.from("%PDF-1.7\nsecond\n")]
  const state = { mime: "application/pdf", size: bytes[1].length, truncated: false, denied: false }
  const reads: string[] = []
  const downloads: string[] = []
  const captures: string[] = []

  fixture.control.route = async (request) => {
    const pathname = new URL(request.url).pathname
    if (pathname.endsWith("/executor/uploads")) {
      const file = (await request.formData()).get("upload[file]")
      if (!(file instanceof File)) throw new Error("Expected an ACP transcript.")

      captures.push(await file.text())
      return Response.json(
        {
          upload: {
            public_id: crypto.randomUUID(),
            filename: file.name,
            content_type: file.type,
            byte_size: file.size,
            created_at: new Date().toISOString(),
          },
        },
        { status: 201 },
      )
    }
    const match = /\/attachments\/([^/]+)(\/bytes)?$/.exec(pathname)
    if (!match) return
    expect(request.headers.get("Claim-Token")).toBe("claim-token")
    const id = match[1]
    if (match[2]) {
      downloads.push(id)
      return new Response(id === first ? bytes[0] : state.truncated ? bytes[1].subarray(0, 1) : bytes[1])
    }
    reads.push(id)
    if (id === second && state.denied) return Response.json({ error: { code: "not_found" } }, { status: 404 })

    return Response.json({
      upload: {
        public_id: id,
        filename: "fixture.pdf",
        content_type: id === first ? "application/pdf" : state.mime,
        byte_size: id === first ? bytes[0].length : state.size,
        created_at: new Date().toISOString(),
      },
    })
  }
  const signal = new AbortController().signal
  const tool = client.tool()!
  const run = (agent: string, attachments: string[], token?: string) =>
    runClaim(
      fixture.client,
      fixture.add("run", crypto.randomUUID(), "delegate_agent", {
        tool_input: { agent, prompt: "Read the PDFs", attachments },
      }),
      peer.work,
      signal,
      undefined,
      undefined,
      [tool],
      undefined,
      token,
    )
  try {
    expect(await run("plain", [first], "claim-token")).toMatchObject({
      is_error: true,
      content: expect.stringContaining("does not advertise embedded context"),
    })
    expect(await run("pdf", [first])).toMatchObject({
      is_error: true,
      content: expect.stringContaining("requires an active executor claim"),
    })
    expect(await run("pdf", ["file:///wrong.pdf"], "claim-token")).toMatchObject({
      is_error: true,
      content: expect.stringContaining("Nexus attachment reference or upload UUID"),
    })
    expect(reads).toEqual([])
    expect(downloads).toEqual([])

    for (const [change, downloadCount] of [
      [{ denied: true }, 0],
      [{ mime: "image/png" }, 0],
      [{ size: 0 }, 0],
      [{ size: 16 * 1024 * 1024 + 1 }, 0],
      [{ truncated: true }, 1],
    ] as const) {
      Object.assign(state, { mime: "application/pdf", size: bytes[1].length, truncated: false, denied: false }, change)
      downloads.length = 0
      expect(await run("pdf", [first, second], "claim-token")).toMatchObject({ is_error: true })
      expect(downloads).toHaveLength(1 + downloadCount)
    }
    expect(peer.events.filter((event) => event.event === "prompt")).toEqual([])

    bytes[1] = Buffer.alloc(16 * 1024 * 1024)
    bytes[1].write("%PDF-1.7\n")
    state.size = bytes[1].length
    state.truncated = false
    downloads.length = 0
    const result = await run("pdf", ["NEXUS://UPLOADS/" + second.toUpperCase(), first], "claim-token")
    expect(result.is_error).toBe(false)
    expect(downloads).toEqual([second, first])
    const selected = [second, first].map((id, index) => ({
      uri: "nexus://uploads/" + id,
      mimeType: "application/pdf",
      size: bytes[1 - index].length,
      sha256: createHash("sha256")
        .update(bytes[1 - index])
        .digest("hex"),
    }))
    expect(peer.events.find((event) => event.event === "attachments")?.resources).toMatchObject(
      selected.map((entry) => ({ uri: entry.uri, mimeType: entry.mimeType, sha256: entry.sha256 })),
    )
    const frames = captures[0]
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const sent = frames.find((frame) => frame.direction === "out" && frame.message.method === "session/prompt")
    expect(sent.message.params.prompt).toEqual([
      { type: "text", text: "Read the PDFs" },
      ...selected.map((entry) => ({
        type: "resource",
        resource: { uri: entry.uri, mimeType: entry.mimeType, size: entry.size },
      })),
    ])
  } finally {
    await client.close()
    await peer.close()
    await fixture.close()
  }
})

test("attachments transfer whole large media, keep imports outside project files and preserve previous complete downloads", async () => {
  const fixture = await executorFixture()
  const signal = new AbortController().signal
  const bytes = Buffer.alloc(16 * 1024 * 1024 + 1, 65)
  const id = crypto.randomUUID()
  const upload = {
    public_id: id,
    filename: "report final.pdf",
    content_type: "application/pdf",
    byte_size: bytes.length,
    created_at: new Date().toISOString(),
  }
  const published: { type: string; hash: string }[] = []
  let incomplete = false
  fixture.control.route = async (request) => {
    const path = new URL(request.url).pathname
    if (path.endsWith("/attachments/" + id)) {
      expect(request.headers.get("Claim-Token")).toBe("claim-token")
      return Response.json({ upload })
    }
    if (path.endsWith("/attachments/" + id + "/bytes")) return new Response(incomplete ? bytes.subarray(0, 10) : bytes)
    if (path.endsWith("/executor/uploads")) {
      const form = await request.formData()
      const file = form.get("upload[file]")
      if (!(file instanceof Blob)) throw new Error("Expected uploaded file")
      published.push({
        type: file.type,
        hash: createHash("sha256")
          .update(Buffer.from(await file.arrayBuffer()))
          .digest("hex"),
      })
      return Response.json({ upload }, { status: 201 })
    }
  }
  try {
    const row = fixture.add("run", "import", "file_import", {
      tool_input: { upload: "NEXUS://UPLOADS/" + id.toUpperCase() },
    })
    const artifacts = join(fixture.directory, "runtime-artifacts")
    const imported = await runClaim(
      fixture.client,
      row,
      fixture.directory,
      signal,
      undefined,
      undefined,
      [],
      undefined,
      "claim-token",
      undefined,
      undefined,
      artifacts,
    )
    const result = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }))(imported.structured_content)
    expect(result.path).toBe(join(artifacts, id + "-report_final.pdf"))
    expect(Bun.file(result.path).size).toBe(bytes.length)
    expect(await Bun.file(join(fixture.directory, "nexus-attachments")).exists()).toBe(false)
    incomplete = true
    expect(
      await runClaim(
        fixture.client,
        row,
        fixture.directory,
        signal,
        undefined,
        undefined,
        [],
        undefined,
        "claim-token",
        undefined,
        undefined,
        artifacts,
      ),
    ).toMatchObject({ is_error: true })
    expect(await readdir(artifacts)).toEqual([id + "-report_final.pdf"])
    expect(Bun.file(result.path).size).toBe(bytes.length)
    await writeFile(join(fixture.directory, "image.png"), bytes)
    const read = fixture.add("run", "read", "read", { tool_input: { path: "image.png" } })
    expect(await runClaim(fixture.client, read, fixture.directory, signal)).toMatchObject({
      content: expect.arrayContaining([expect.objectContaining({ type: "resource_link" })]),
    })
    const publish = fixture.add("run", "publish", "file_publish", { tool_input: { path: result.path } })
    await runClaim(fixture.client, publish, fixture.directory, signal)
    expect(published).toEqual([
      { type: "image/png", hash: createHash("sha256").update(bytes).digest("hex") },
      { type: "application/pdf", hash: createHash("sha256").update(bytes).digest("hex") },
    ])
  } finally {
    await fixture.close()
  }
})

test("operator file capture preserves media type and metadata for paths outside the captured root", async () => {
  const fixture = await executorFixture()
  const root = join(fixture.directory, "project")
  const path = join(fixture.directory, "capture.png")
  await mkdir(root)
  await writeFile(path, "image bytes")
  const uploaded: string[] = []
  fixture.control.route = async (request) => {
    if (!new URL(request.url).pathname.endsWith("/executor/uploads")) return
    const file = (await request.formData()).get("upload[file]")
    if (!(file instanceof File)) throw new Error("Expected a file")
    uploaded.push(await file.text())
    return Response.json(
      {
        upload: {
          public_id: crypto.randomUUID(),
          filename: file.name,
          content_type: file.type,
          byte_size: file.size,
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    )
  }
  try {
    const row = fixture.add("run", "bytes", "files_bytes", { tool_input: { path: "../capture.png" } })
    expect(await runClaim(fixture.client, row, root, new AbortController().signal)).toMatchObject({
      content: [
        { type: "text", text: `${path} (image/png, 11 bytes)` },
        { type: "resource_link", name: "capture.png", mimeType: "image/png", size: 11 },
      ],
    })
    expect(uploaded).toEqual(["image bytes"])
  } finally {
    await fixture.close()
  }
})

const hostTest = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Session.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
  ]),
)

hostTest.live(
  "upload refusal preserves Bash, read, operator bytes and web results while file_publish completes with an error",
  () =>
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      const sessions = yield* Session.Service
      const fixture = yield* Effect.acquireRelease(Effect.promise(executorFixture), (fixture) =>
        Effect.promise(fixture.close),
      )
      const host = hostTools(locations, sessions)
      const executor = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new NexusExecutor({
              executor: fixture.client,
              id: "executor",
              storage: fixture.directory,
              root: fixture.directory,
              extensions: () => [],
              host,
            }),
        ),
        (executor) => Effect.promise(() => executor.close()),
      )

      yield* Effect.promise(async () => {
        const artifacts = join(fixture.directory, "web-captures")
        const image = Buffer.from([0, 255, 42])
        const attempted: string[] = []
        fixture.control.route = async (request) => {
          const route = new URL(request.url).pathname
          if (route === "/web.png") return new Response(image, { headers: { "Content-Type": "image/png" } })
          if (!route.endsWith("/executor/uploads")) return
          const file = (await request.formData()).get("upload[file]")
          if (!(file instanceof File)) throw new Error("Expected uploaded data")
          attempted.push(file.name)
          return Response.json({ error: { code: "uploads_disabled" } }, { status: 422 })
        }

        await writeFile(join(fixture.directory, "image.png"), image)
        fixture.add("run", "read", "read", { tool_input: { path: "image.png" } })
        fixture.add("run", "bytes", "files_bytes", { tool_input: { path: "image.png" } })
        fixture.add("run", "publish", "file_publish", { tool_input: { path: "image.png" } })
        fixture.add("run", "bash", "bash", {
          // Invoke Bun from the native shell so the output is portable.
          tool_input: {
            command: `bun -e "console.log('head'); console.log('kept\\n'.repeat(2100))"`,
          },
        })
        await executor.sweep()
        await executor.drain()

        const commits = new Map(fixture.commits.map((entry) => [entry.task, entry.body]))
        for (const task of ["read", "bytes"])
          expect(commits.get(task)).toMatchObject({
            outcome: "completed",
            content: expect.stringContaining("image.png"),
          })
        expect(commits.get("read")?.is_error).toBeUndefined()
        expect(commits.get("bytes")?.is_error).toBeUndefined()
        expect(commits.get("publish")).toMatchObject({
          outcome: "completed",
          is_error: true,
          content: "File publication failed; no downloadable artifact was produced.",
        })
        expect(commits.get("bash")).toMatchObject({
          outcome: "completed",
          is_error: false,
          content: expect.stringContaining("Showing lines"),
          structured_content: { exit_status: 0, truncation: { truncated_by: "lines" } },
        })

        const signal = new AbortController().signal
        const result = await webFetch(
          new URL("/web.png", fixture.server.url).href,
          signal,
          async (blob, name) => {
            await fixture.client.uploads.create(blob, name, { signal })
            return {}
          },
          { artifacts, allowPrivateNetwork: true },
        )
        expect(result).toMatchObject({
          content: expect.stringContaining("3B saved to"),
          structured_content: { status: 200, bytes: 3, content_type: "image/png" },
        })
        expect(result.is_error).toBeUndefined()
        const [capture] = await readdir(artifacts)
        expect(await Bun.file(join(artifacts, capture)).bytes()).toEqual(new Uint8Array(image))
        expect(attempted.sort()).toEqual([
          expect.stringMatching(/^bash-.*\.log$/),
          "image.png",
          "image.png",
          "image.png",
          capture,
        ])
      })
    }),
)

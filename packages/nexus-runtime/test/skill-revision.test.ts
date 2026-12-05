import { expect, test } from "bun:test"
import { NexusApplication } from "../src/application"
import { storeFixture } from "./fixture/store"

test("publishing and removing skills use the revision and collection the editor reviewed", async () => {
  const writes: unknown[] = []
  let collection = "original"
  const fixture = storeFixture(async (request) => {
    const path = new URL(request.url).pathname
    if (path.endsWith("/profile/memory_collections"))
      return Response.json({
        memory_collections: [
          {
            public_id: collection,
            name: "Skills",
            description: null,
            archived_at: null,
            speaker_public_id: null,
            scope: "agent",
            owner_public_id: "main",
            is_default: true,
            lock_version: 0,
            created_at: "now",
            updated_at: "now",
            writable: true,
            manageable: true,
          },
        ],
        pagination: { next_after: null },
      })
    if (path.endsWith("/documents/show"))
      return Response.json({
        memory: {
          collection_public_id: collection,
          public_id: "note",
          lock_version: 4,
          path: "skills/example",
          bytesize: 4,
          content: "newer",
          written_at: "now",
        },
      })
    if (path.includes("/documents")) {
      writes.push(await request.json())
      return Response.json({ error: { code: "stale_object" } }, { status: 409 })
    }
  })
  const app = new NexusApplication(
    fixture.client,
    { workspace: "workspace", agent: "main", runner: "runner" },
    () => ({}),
  )
  const reviewed = { collection: "original", id: "note", version: 3 }
  try {
    await expect(
      app.operations.command({
        action: "skill.push",
        scope: "agent",
        name: "example",
        description: "",
        content: "draft",
        reviewed,
      }),
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      app.operations.command({
        action: "skill.remove",
        scope: "agent",
        name: "example",
        reviewed,
      }),
    ).rejects.toMatchObject({ status: 409 })
    expect(writes).toHaveLength(2)
    for (const write of writes)
      expect(write).toMatchObject({ memory: { expected_public_id: "note", expected_lock_version: 3 } })

    collection = "replacement"
    await expect(
      app.operations.command({
        action: "skill.remove",
        scope: "agent",
        name: "example",
        reviewed,
      }),
    ).rejects.toThrow(/collection changed/i)
    expect(writes).toHaveLength(2)
  } finally {
    fixture.server.stop(true)
  }
})

import type { PromptResponse } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { createAcpFixture, expectOk, initialize, newSession } from "./subprocess"

const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="

describe("acp prompt content subprocess", () => {
  test("returns exhausted provider quota with its retry delay", async () => {
    await using fixture = await createAcpFixture({
      respond: () =>
        Response.json(
          { error: { code: "insufficient_quota", message: "Weekly limit reached" } },
          { status: 429, headers: { "retry-after": "3600" } },
        ),
    })
    const acp = fixture.spawn()
    await initialize(acp)
    const session = await newSession(acp, fixture.home)
    const response = await acp.request<PromptResponse>("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Hello" }],
    })
    expect(response.error).toEqual({
      code: -32003,
      message: "Weekly limit reached",
      data: { service: "session", errorName: "provider.quota", status: 429, retryAfterMs: 3_600_000 },
    })
  }, 60_000)

  test("accepts embedded text resource, inline and remote image, and file resource link prompt content", async () => {
    // The first prompt generates a title concurrently with the reply. Let the title request
    // (which has no tools) complete before streaming the reply so P-WIRE can check their order.
    await using fixture = await createAcpFixture({
      async respond(request): Promise<string> {
        if (request && typeof request === "object" && "tools" in request) await title
        return "accepted"
      },
    })
    await Bun.write(path.join(fixture.home, "README.md"), "# ACP content smoke\n")
    const acp = fixture.spawn()
    await initialize(acp)
    const session = await newSession(acp, fixture.home)
    const title = acp.waitForMessage(
      (message) =>
        message.method === "session/update" &&
        isDeepStrictEqual(message.params, {
          sessionId: session.sessionId,
          update: { sessionUpdate: "session_info_update", title: "accepted" },
        }),
      "initial session title",
    )

    expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: "Use this embedded resource." },
          {
            type: "resource",
            resource: { uri: "file:///context.txt", mimeType: "text/plain", text: "embedded context" },
          },
        ],
      }),
    )

    expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: "Use this image." },
          {
            type: "image",
            mimeType: "image/png",
            data: tinyPng,
          },
        ],
      }),
    )

    const remote = expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: "Use this remote image." },
          { type: "image", mimeType: "image/png", data: "", uri: "https://example.com/remote.png" },
        ],
      }),
    )

    const linked = expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: "Use this linked file." },
          {
            type: "resource_link",
            uri: pathToFileURL(path.join(fixture.home, "README.md")).href,
            name: "README.md",
            mimeType: "text/markdown",
          },
        ],
      }),
    )

    const missing = expectOk(
      await acp.request<PromptResponse>("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: "Use this missing file." },
          {
            type: "resource_link",
            uri: pathToFileURL(path.join(fixture.home, "missing.md")).href,
            name: "missing.md",
          },
        ],
      }),
    )

    expect(remote.stopReason).toBe("end_turn")
    expect(linked.stopReason).toBe("end_turn")
    expect(missing.stopReason).toBe("end_turn")
    expect(fixture.llm.requests.length).toBeGreaterThanOrEqual(5)
  }, 60_000)
})

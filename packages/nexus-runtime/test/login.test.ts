import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Schema } from "effect"
import { NexusPlatformRequest } from "@opencode/protocol/nexus-platform"
import { HumanLogin } from "../src/login"

test("PKCE login binds its state to the loopback callback and restores a separate Human platform credential", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nexus-login-"))
  const exchanges: URLSearchParams[] = []
  const authorizations: (string | null)[] = []
  const refusals = { error: { code: "conflict", message: "Operation changed" }, detail: "x".repeat(4500) }
  const providerKeys: (string | null)[] = []
  const definitions: unknown[] = []
  const upgrades: { key: string | null; body: unknown }[] = []
  using nexus = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/oauth/token") {
        exchanges.push(new URLSearchParams(await request.text()))
        return Response.json({
          plane: "platform",
          scope: "application",
          user: { public_id: "human", display_name: "Human", role: "member" },
          token_type: "Bearer",
          refresh_token: "fixture-refresh",
          access_token: "fixture-human",
          expires_in: 3600,
        })
      }
      if (path === "/api/v1/profile") {
        authorizations.push(request.headers.get("authorization"))
        return Response.json({
          member: { public_id: "human", role: "member", kind: "human" },
          credential_plane: "platform",
        })
      }
      if (path === "/oauth/revoke") return new Response(null)
      if (path === "/api/v1/admin/model_providers") {
        expect(request.headers.get("authorization")).toBe("Bearer fixture-human")

        if (request.url.endsWith("?ref=provider%2Fmodel")) {
          expect(request.headers.get("if-match")).toBe('"reviewed"')
          expect(request.headers.get("if-none-match")).toBe('"previous"')
          expect(request.headers.get("idempotency-key")).toBe("conditional")
          expect(request.headers.get("ignored")).toBeNull()

          return new Response("429", {
            status: 429,
            headers: { "retry-after": "10", etag: '"saved"', "x-private": "excluded" },
          })
        }
        if (request.url.endsWith("?redirect=1"))
          return new Response(null, { status: 302, headers: { location: "/private" } })

        providerKeys.push(request.headers.get("idempotency-key"))

        return Response.json({ model_providers: [] })
      }
      if (path === "/api/v1/admin/model_providers/link%2Fgateway/definition") {
        expect(request.method).toBe("PUT")
        definitions.push(await request.json())

        return Response.json({ error: { code: "stale_version" } }, { status: 409 })
      }
      if (path === "/api/v1/admin/deployment/upgrades") {
        upgrades.push({ key: request.headers.get("idempotency-key"), body: await request.json() })

        return Response.json(refusals, { status: 409, headers: { etag: '"saved"' } })
      }
      return new Response(null, { status: 404 })
    },
  })
  const login = new HumanLogin(directory)
  try {
    const authorization = new URL(await login.start(nexus.url.origin, "opencode.fixture"))
    expect(authorization.searchParams.get("connection_mode")).toBe("login")
    expect(authorization.searchParams.get("agent_identifier")).toBe("opencode.fixture")
    const callback = new URL(authorization.searchParams.get("redirect_uri")!)
    callback.searchParams.set("state", "wrong")
    callback.searchParams.set("code", "fixture-code")
    expect((await fetch(callback)).status).toBe(400)
    expect(exchanges).toBeEmpty()
    callback.searchParams.set("state", authorization.searchParams.get("state")!)
    expect((await fetch(callback)).status).toBe(200)
    expect(exchanges).toHaveLength(1)
    expect(createHash("sha256").update(exchanges[0]!.get("code_verifier")!).digest("base64url")).toBe(
      authorization.searchParams.get("code_challenge")!,
    )
    await login.close()
    const restored = new HumanLogin(directory)
    expect(await restored.account(nexus.url.origin)).toEqual({ id: "human", role: "member" })
    expect(authorizations).toEqual(["Bearer fixture-human"])
    await expect(
      restored.request(nexus.url.origin, { principal: "other", path: "/api/v1/admin/model_providers", method: "GET" }),
    ).rejects.toThrow("this Human")
    await expect(
      restored.request(nexus.url.origin, { principal: "human", path: "/api/v1/%2e%2e/private", method: "GET" }),
    ).rejects.toThrow("resource")
    expect(
      await restored.request(nexus.url.origin, {
        principal: "human",
        path: "/api/v1/admin/model_providers",
        method: "GET",
        key: "operation",
      }),
    ).toEqual({ model_providers: [] })
    const request = {
      principal: "human",
      path: "/api/v1/admin/model_providers",
      method: "GET",
      response: true,
    } as const

    expect(
      await restored.request(nexus.url.origin, {
        ...request,
        path: request.path + "?ref=provider%2Fmodel",
        headers: {
          Authorization: "attacker-provided",
          "If-Match": '"reviewed"',
          "If-None-Match": '"previous"',
          "Idempotency-Key": "conditional",
          Ignored: "excluded",
        },
        timeout: 10,
      }),
    ).toEqual({
      status: 429,
      body: "429",
      headers: { "content-type": "text/plain;charset=utf-8", "retry-after": "10", etag: '"saved"' },
    })
    expect(await restored.request(nexus.url.origin, { ...request, path: request.path + "?redirect=1" })).toEqual({
      status: 302,
      body: null,
      headers: { location: "/private" },
    })

    const list = {
      action: "platform.command",
      principal: "human",
      operation: { action: "provider.list" },
    } as const

    await expect(restored.command(nexus.url.origin, { ...list, principal: "other" })).rejects.toThrow("this Human")
    expect(await restored.command(nexus.url.origin, list)).toEqual({ ok: true, body: [] })
    expect(providerKeys).toEqual(["operation", null])

    const definition = { models: ["one", "two"] }

    expect(
      await restored.command(nexus.url.origin, {
        ...list,
        operation: { action: "provider.definition.set", id: "link/gateway", expected_lock_version: 6, definition },
      }),
    ).toMatchObject({ ok: false, status: 409, body: { error: { code: "stale_version" } } })
    expect(definitions).toEqual([{ command: { expected_lock_version: 6, definition } }])

    const candidate = { release: "v2", images: [{ name: "nexus", reference: "example/nexus:v2" }] }

    expect(
      await restored.command(nexus.url.origin, {
        ...list,
        operation: { action: "deployment.upgrade", key: "upgrade-operation", candidate, backup: false },
      }),
    ).toEqual({
      ok: false,
      status: 409,
      body: refusals,
      headers: { "content-type": "application/json;charset=utf-8", etag: '"saved"' },
    })
    expect(upgrades).toEqual([{ key: "upgrade-operation", body: { candidate, backup: false } }])
    expect(await restored.account("http://localhost:1")).toBeNull()
    await restored.logout(nexus.url.origin)
    expect(await restored.account(nexus.url.origin)).toBeNull()
  } finally {
    await login.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("Platform proxy bounds caller timeouts in seconds", () => {
  const accepts = Schema.is(NexusPlatformRequest)
  const request = { action: "platform.request", principal: "human", path: "/api/v1/profile", method: "GET" }

  expect(accepts(request)).toBe(true)
  expect(accepts({ ...request, timeout: 0.5 })).toBe(true)
  expect(accepts({ ...request, timeout: 120 })).toBe(true)

  for (const timeout of [0, -1, 120.001, Infinity, NaN]) {
    expect(accepts({ ...request, timeout })).toBe(false)
  }
})

test("concurrent Human verifications share one in-flight profile read and observe revocation immediately", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nexus-login-coalesce-"))
  let profiles = 0
  let revoked = false
  using nexus = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/oauth/token")
        return Response.json({
          plane: "platform",
          scope: "application",
          user: { public_id: "human", display_name: "Human", role: "member" },
          token_type: "Bearer",
          refresh_token: "fixture-refresh",
          access_token: "fixture-human",
          expires_in: 3600,
        })
      if (path === "/api/v1/profile") {
        profiles++
        if (revoked) return Response.json({ error: { code: "unauthorized" } }, { status: 401 })
        return Response.json({
          member: { public_id: "human", role: "member", kind: "human" },
          credential_plane: "platform",
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  const login = new HumanLogin(directory)
  try {
    const authorization = new URL(await login.start(nexus.url.origin, "opencode.fixture"))
    const callback = new URL(authorization.searchParams.get("redirect_uri")!)
    callback.searchParams.set("state", authorization.searchParams.get("state")!)
    callback.searchParams.set("code", "fixture-code")
    expect((await fetch(callback)).status).toBe(200)

    const accounts = await Promise.all(Array.from({ length: 5 }, () => login.account(nexus.url.origin)))
    expect(accounts).toEqual(Array.from({ length: 5 }, () => ({ id: "human", role: "member" })))
    expect(profiles).toBe(1)

    revoked = true
    const failures = await Promise.allSettled([login.account(nexus.url.origin), login.account(nexus.url.origin)])
    expect(profiles).toBe(2)
    for (const failure of failures) {
      expect(failure.status).toBe("rejected")
      expect((failure as PromiseRejectedResult).reason).toMatchObject({ status: 401 })
    }
    await expect(login.account(nexus.url.origin)).rejects.toMatchObject({ status: 401 })
    expect(profiles).toBe(3)
  } finally {
    await login.close()
    await rm(directory, { recursive: true, force: true })
  }
})

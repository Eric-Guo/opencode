#!/usr/bin/env bun
// The real TS entrypoint runs its pre-dispatch SSO hook. Supply only the request function,
// keeping the production response decryption, identity cache and environment handling.
import { mock } from "bun:test"
import { createCipheriv } from "node:crypto"
import { appendFile } from "node:fs/promises"
import path from "node:path"
import { ConsoleAccess } from "../../../../core/src/console-access"
import { ensureSsoUsername } from "../../../../thape/src/sso"

const cli = path.resolve(import.meta.dir, "../../../../cli")
const ensure = ensureSsoUsername
const key = "0123456789abcdef"
process.env.SIGMA_AES_128_ECB_KEY = key
mock.module(Bun.resolveSync("@opencode/thape/sso", cli), () => ({
  ensureSsoUsername: () =>
    ensure(async (_, init) => {
      const headers = new Headers(init.headers)
      const allowed = headers.get("authorization") === "Bearer fixture-member"
      await appendFile(
        path.join(process.env.HOME!, "requests"),
        `${process.pid} ${process.argv[2]} ${init.method} ${headers.get("JWT-AUD")} ${allowed}\n`,
      )
      if (!allowed) return new Response(null, { status: 401 })
      const cipher = createCipheriv("aes-128-ecb", Buffer.from(key), null)
      const payload = JSON.stringify({
        chinese_name: "Fixture Member",
        clerk_code: "F17",
        opencode_api_key: "fixture-provider-key",
        hide_agents: ["fixture-private"],
      })
      return Response.json({ data: Buffer.concat([cipher.update(payload), cipher.final()]).toString("base64") })
    }),
}))

if (ensureSsoUsername === ensure) throw new Error("SSO fixture did not intercept the request")
// A provider key also activates Console sync. Keep all its requests on loopback.
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }) })
listener.unref()
const local = () => listener.url.origin
mock.module(Bun.resolveSync("../../../../core/src/console-access", import.meta.dir), () => ({ server: local }))
if (ConsoleAccess.server !== local) throw new Error("Console fixture did not intercept the request")
await import(path.join(cli, "src/index.ts"))

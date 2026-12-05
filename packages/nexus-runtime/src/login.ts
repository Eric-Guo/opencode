import { APIError, ApplicationOAuth, OAuthCredentials, PlatformClient } from "@cybros/agent"
import { createHash } from "node:crypto"
import { createServer, type Server } from "node:http"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { vault } from "./storage"
import { Schema } from "effect"
import type { NexusPlatformCommand, NexusPlatformRequest } from "@opencode/protocol/nexus-platform"
import { platformCommand, platformHeaders } from "./platform"

const PlatformBody = Schema.fromJsonString(Schema.Json)

async function platformResponse(response: Pick<Response, "text" | "status"> & { headers: Pick<Headers, "get"> }) {
  const text = await response.text()
  const headers = platformHeaders(response.headers)
  const media = headers["content-type"]?.split(";")[0]?.trim().toLowerCase()
  const decoded =
    media === "application/json" || media?.endsWith("+json")
      ? Schema.decodeUnknownOption(PlatformBody)(text)
      : undefined

  return { status: response.status, body: decoded?._tag === "Some" ? decoded.value : text || null, headers }
}

export class HumanLogin {
  private listener?: Server
  private pending?: Promise<string>
  private callback?: Promise<void>
  private identity?: { origin: string; credentials: OAuthCredentials }
  private cancel?: AbortController
  private devicePending?: Promise<void>
  private deviceState?: { url: string; code: string; error?: string }
  private readonly verifications = new Map<string, Promise<{ id: string; role: string }>>()

  constructor(private readonly directory: string) {}

  async device(origin: string, identifier: string) {
    if (this.devicePending) return this.deviceState!
    if (this.pending || (await this.account(origin))) throw new Error("A Nexus sign-in is already active.")

    const authority = new ApplicationOAuth({ baseURL: origin })
    const authorization = await authority.requestDeviceAuthorization({ agent_identifier: identifier }, "login")
    this.cancel = new AbortController()
    this.deviceState = { url: authorization.verification_uri_complete, code: authorization.user_code }
    this.devicePending = authority
      .awaitCredentials(authorization, { signal: this.cancel.signal })
      .then(async (grant) => {
        if (!grant.platform_access_token || grant.agent || grant.runner || !grant.user)
          throw new Error("Unexpected Nexus login authority.")
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        this.identity = {
          origin,
          credentials: await OAuthCredentials.issue({ authority, credentials: grant, store: this.store(origin) }),
        }
      })
      .catch((error: unknown) => {
        if (this.deviceState) this.deviceState.error = error instanceof Error ? error.message : "Nexus sign-in failed."
      })
      .finally(() => {
        this.devicePending = undefined
      })
    return this.deviceState
  }

  async request(origin: string, input: Omit<typeof NexusPlatformRequest.Type, "action">) {
    const path = decodeURIComponent(input.path.split("?")[0])
    if (
      !input.path.startsWith("/api/v1/") ||
      !path.startsWith("/api/v1/") ||
      /[\u0000-\u0020\u007f]/.test(input.path) ||
      path.includes("\\") ||
      path.split("/").some((part) => part === "." || part === "..") ||
      input.path.includes("#")
    )
      throw new Error("Name a Nexus /api/v1 resource.")
    const credentials = await this.requirePrincipal(origin, input.principal)
    const headers = new Headers({
      authorization: "Bearer " + (await credentials.provider("platform")()),
      "content-type": "application/json",
    })

    for (const [name, value] of Object.entries(input.headers ?? {})) {
      if (["if-match", "if-none-match", "idempotency-key"].includes(name.toLowerCase())) headers.set(name, value)
    }
    if (input.key) headers.set("idempotency-key", input.key)

    const response = await fetch(new URL(input.path, origin), {
      method: input.method,
      redirect: input.response ? "manual" : "error",
      signal: AbortSignal.timeout(Math.ceil((input.timeout ?? 30) * 1000)),
      headers,
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    })
    if (input.response) return platformResponse(response)

    const text = await response.text()

    if (!response.ok) throw new Error("Nexus platform request failed (" + response.status + "): " + text.slice(0, 2000))

    return text ? Schema.decodeUnknownSync(PlatformBody)(text) : null
  }

  async command(origin: string, input: typeof NexusPlatformCommand.Type) {
    const credentials = await this.requirePrincipal(origin, input.principal)
    let refusal: Awaited<ReturnType<typeof platformResponse>> | undefined
    const client = new PlatformClient({
      baseURL: origin,
      credentialProvider: credentials.provider("platform"),
      fetch: async (request, init) => {
        const response = await fetch(request, init)

        if (!response.ok) refusal = await platformResponse(response.clone())

        return response
      },
    })

    try {
      return { ok: true, body: await platformCommand(client, input.operation) }
    } catch (error) {
      if (!(error instanceof APIError) || !refusal) throw error

      return { ok: false, ...refusal }
    }
  }

  private async requirePrincipal(origin: string, principal: string) {
    const account = await this.account(origin)
    if (!account || account.id !== principal) throw new Error("Sign in with this Human's Nexus account first.")

    return (await this.credentials(origin))!
  }

  private store(origin: string) {
    return vault(join(this.directory, createHash("sha256").update(origin).digest("hex") + ".json"))
  }

  start(origin: string, identifier: string) {
    if (this.devicePending) return Promise.reject(new Error("Device sign-in is already active."))
    if (this.pending) return this.pending
    this.cancel = new AbortController()
    this.pending = this.listen(origin, identifier, this.cancel.signal).catch((error) => {
      this.pending = undefined
      throw error
    })
    return this.pending
  }

  private async listen(origin: string, identifier: string, signal: AbortSignal) {
    if (await this.account(origin)) throw new Error("Sign out of this Nexus account before signing in again.")
    const authority = new ApplicationOAuth({ baseURL: origin })
    const pkce = await ApplicationOAuth.pkce()
    signal.throwIfAborted()
    const server = createServer()
    this.listener = server
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Could not open the sign-in callback.")
    const redirect = "http://127.0.0.1:" + address.port + "/auth/callback"
    const timeout = setTimeout(() => {
      void this.close()
    }, 5 * 60000)
    timeout.unref()
    server.once("close", () => clearTimeout(timeout))
    server.on("request", (request, response) => {
      response.setHeader("Cache-Control", "no-store")
      response.setHeader("Content-Type", "text/plain; charset=utf-8")
      const url = URL.parse(request.url ?? "/", redirect)
      if (
        request.method !== "GET" ||
        request.headers.host !== new URL(redirect).host ||
        url?.pathname !== "/auth/callback" ||
        url.searchParams.get("state") !== pkce.state
      ) {
        response.writeHead(400).end("Invalid Nexus sign-in callback.")
        return
      }
      if (this.callback) {
        response.writeHead(409).end("Sign-in is being completed.")
        return
      }
      const code = url.searchParams.get("code")
      if (!code) {
        response.writeHead(400).end("Nexus sign-in was cancelled.")
        void this.close()
        return
      }
      this.callback = (async () => {
        const grant = await authority.exchangeCode(
          { code, redirect_uri: redirect, code_verifier: pkce.code_verifier },
          { signal },
        )
        if (!grant.platform_access_token || grant.agent || grant.runner || !grant.user)
          throw new Error("Unexpected Nexus login authority.")
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        const credentials = await OAuthCredentials.issue({ authority, credentials: grant, store: this.store(origin) })
        this.identity = { origin, credentials }
        response.end("Signed in to Nexus. You can close this window.")
      })()
        .catch(() => {
          response.writeHead(400).end("Nexus could not complete sign-in. Start sign-in again in OpenCode.")
        })
        .finally(() => {
          server.close()
          this.listener = undefined
          this.callback = undefined
          this.pending = undefined
        })
    })
    return authority.authorizationURL({
      redirect_uri: redirect,
      state: pkce.state,
      code_challenge: pkce.code_challenge,
      connection_mode: "login",
      claims: { agent_identifier: identifier, agent_display_name: "OpenCode", executor_display_name: "OpenCode Local" },
    })
  }

  private async credentials(origin: string) {
    if (this.identity?.origin === origin) return this.identity.credentials
    const credentials = await OAuthCredentials.load({
      authority: new ApplicationOAuth({ baseURL: origin }),
      store: this.store(origin),
    })
    if (credentials) this.identity = { origin, credentials }
    return credentials
  }

  // Concurrent verifications carrying the same bearer share one in-flight
  // profile read; nothing is cached, so a later request observes revocation.
  async account(origin: string) {
    const credentials = await this.credentials(origin)
    if (!credentials) return null
    const bearer = await credentials.provider("platform")()
    const pending = this.verifications.get(bearer)
    if (pending) return pending
    const verification = new PlatformClient({
      baseURL: origin,
      credentialProvider: credentials.provider("platform"),
    }).profile
      .fetch()
      .then((profile) => {
        if (profile.member.kind !== "human") throw new Error("Expected a Human Nexus account.")
        return { id: profile.member.public_id, role: profile.member.role }
      })
      .finally(() => {
        this.verifications.delete(bearer)
      })
    this.verifications.set(bearer, verification)
    return verification
  }

  async memberCredential(origin: string) {
    const credentials = await this.credentials(origin)

    return credentials ? credentials.memberCredential() : null
  }

  async platform(origin: string) {
    const credentials = await this.credentials(origin)

    if (!credentials) throw new Error("Sign in to Nexus as a Human first.")

    const client = new PlatformClient({ baseURL: origin, credentialProvider: credentials.provider("platform") })

    if ((await client.profile.fetch()).member.kind !== "human") throw new Error("Expected a Human Nexus account.")

    return client
  }

  async logout(origin: string) {
    await this.close()
    const credentials = await this.credentials(origin)
    await credentials?.revoke()
    this.identity = undefined
  }

  async close() {
    this.cancel?.abort()
    await this.devicePending
    await this.pending?.catch(() => {})
    this.listener?.close()
    await this.callback
    await this.identity?.credentials.drain()
    this.listener = undefined
    this.pending = undefined
  }
}

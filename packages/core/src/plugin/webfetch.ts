export * as HostedWebFetch from "./webfetch.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { ConfigWebFetch } from "@opencode/schema/config/webfetch"
import type { ConfigPolicy } from "@opencode/schema/config/policy"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ManagedPolicy } from "../managed-policy.js"
import { collectBoundedResponseBody } from "../tool/http-body.js"
import { MAX_MARKDOWN_BYTES } from "../tool/html-markdown.js"
import { WebSearchExa } from "./websearch/exa.js"
import { KimiService } from "./websearch/kimi-service.js"
import { WebSearchMcp } from "./websearch/mcp.js"

const ExaFetch = {
  input: Schema.Struct({ urls: Schema.Array(Schema.String), maxCharacters: Schema.Number }),
  output: Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
  }),
}

export const fetch = Effect.fn("HostedWebFetch.fetch")(function* (
  ctx: Context,
  http: HttpClient.HttpClient,
  provider: Exclude<ConfigWebFetch.Provider, "direct">,
  input: { url: string; callID: string; timeoutSeconds: number; policies: readonly ConfigPolicy.Info[] },
) {
  const authorize = (integration: string, account: string | undefined) => {
    const resource = ManagedPolicy.integrationResource(integration, account)
    return ManagedPolicy.decision(input.policies, "integration.use", resource) === "deny"
      ? Effect.fail(new Error(`Use of the ${integration} integration is denied by policy`))
      : Effect.void
  }

  if (provider === "kimi") {
    const kimi = yield* KimiService.request(ctx, "fetch", input.callID)
    yield* authorize("searchkimi", kimi.account)
    const request = yield* kimi.request.pipe(
      HttpClientRequest.accept("text/markdown"),
      HttpClientRequest.bodyJson({ url: input.url }),
    )
    const response = yield* HttpClient.withScope(HttpClient.filterStatusOk(http)).execute(request)
    const body = yield* collectBoundedResponseBody(
      response,
      MAX_MARKDOWN_BYTES,
      () => new Error(`Response too large (exceeds ${MAX_MARKDOWN_BYTES} byte limit)`),
    )
    return body.toString("utf8")
  }

  const connection = yield* ctx.integration.connection.active("exa")
  const credential = connection ? yield* ctx.integration.connection.resolve(connection) : undefined
  yield* authorize("exa", credential?.type === "key" ? ManagedPolicy.account(credential) : undefined)

  const response = yield* WebSearchMcp.call(
    http,
    WebSearchExa.endpoint,
    "web_fetch_exa",
    ExaFetch,
    // Exa caps extracted text at five million characters. The transport separately bounds bytes.
    { urls: [input.url], maxCharacters: 5_000_000 },
    credential?.type === "key" ? { "x-api-key": credential.key } : {},
    { maximumBytes: MAX_MARKDOWN_BYTES, timeoutSeconds: input.timeoutSeconds },
  )
  const content = response?.content.map((item) => item.text).join("\n\n")
  if (!content) return yield* Effect.fail(new Error("Exa returned no page content"))
  return content
})

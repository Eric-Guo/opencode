export * as KimiService from "./kimi-service.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { HttpClientRequest } from "effect/http"
import { ManagedPolicy } from "../../managed-policy.js"

type Service = "search" | "fetch"

export function override(service: Service) {
  const prefix = service === "search" ? "KIMI_WEB_SEARCH" : "KIMI_WEB_FETCH"
  const endpoint = process.env[`${prefix}_BASE_URL`]?.trim()
  const key = process.env[`${prefix}_API_KEY`]?.trim()
  if (endpoint || key) return { endpoint, key }
}

export const request = Effect.fn("KimiService.request")(function* (
  ctx: Context,
  service: Service,
  toolCallID?: string,
) {
  // A service endpoint override owns its credentials, including a deliberately keyless endpoint.
  const custom = override(service)
  const connection = custom ? undefined : yield* ctx.integration.connection.active("searchkimi")
  const credential = connection ? yield* ctx.integration.connection.resolve(connection) : undefined
  const key = custom?.key || (credential?.type === "key" ? credential.key : undefined)

  if (!custom?.endpoint && !key) return yield* Effect.fail(new Error(`Kimi web ${service} API key is not configured`))

  const base = key?.startsWith("sk-kimi-") ? "https://api.kimi.com/coding/v1" : "https://api.moonshot.cn/v1"
  return {
    request: HttpClientRequest.post(custom?.endpoint || `${base}/${service}`).pipe(
      HttpClientRequest.setHeaders({
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(toolCallID ? { "X-Msh-Tool-Call-Id": toolCallID } : {}),
      }),
    ),
    account: credential && ManagedPolicy.account(credential),
  }
})

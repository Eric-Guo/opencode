export * as SearchKimi from "./searchkimi.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Schema, Scope } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { KimiService } from "./kimi-service.js"

const SearchResponse = Schema.Struct({
  search_results: Schema.Array(
    Schema.Struct({
      url: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      snippet: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.String),
      date: Schema.optionalKey(Schema.String),
    }),
  ),
})

export const Plugin = define<HttpClient.HttpClient | Scope.Scope>({
  id: "opencode.websearch.searchkimi",
  effect: Effect.fn("SearchKimi.Plugin")(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    yield* ctx.integration.transform((draft) => {
      draft.update("searchkimi", (integration) => (integration.name = "SearchKimi"))
      draft.method.update({
        integrationID: "searchkimi",
        method: { type: "key" },
      })
      draft.method.update({
        integrationID: "searchkimi",
        method: { type: "env", names: ["KIMI_API_KEY"] },
      })
    })

    yield* ctx.websearch.transform((draft) => {
      draft.add({
        id: "searchkimi",
        name: "SearchKimi",
        execute: (input) =>
          Effect.gen(function* () {
            const service = yield* KimiService.request(ctx, "search", input.toolCallID)
            const request = yield* service.request.pipe(
              HttpClientRequest.acceptJson,
              HttpClientRequest.bodyJson({ text_query: input.query, search_mode: "links" }),
            )
            const response = yield* HttpClient.withScope(HttpClient.filterStatusOk(http))
              .execute(request)
              .pipe(
                Effect.flatMap(HttpClientResponse.schemaBodyJson(SearchResponse)),
                Effect.scoped,
                Effect.timeoutOrElse({
                  duration: "1 minute",
                  orElse: () => Effect.fail(new Error("Kimi web search request timed out")),
                }),
              )

            return response.search_results.flatMap((item) => {
              if (!item.url) return []
              const published = item.date ? Date.parse(item.date) : undefined
              const content = [item.snippet, item.content].filter(Boolean).join("\n\n")
              return [
                {
                  url: item.url,
                  ...(item.title ? { title: item.title } : {}),
                  ...(content ? { content } : {}),
                  time: published !== undefined && Number.isFinite(published) ? { published } : {},
                },
              ]
            })
          }),
      })
    })
  }),
})

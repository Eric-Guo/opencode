// This entry also adapts the Images API for language-model streams.
import { Effect, Schema, Stream } from "effect"
import { ImageRequestSchema, ImageResponse, type ImageRequest } from "../../image.js"
import { Api } from "../../api.js"
import { Provider } from "../../provider.js"
import { openai, type Settings } from "../openai.js"
import { ProviderShared } from "../../protocols/shared.js"
import { Protocol } from "../../route/protocol.js"
import type { HttpMiddleware, Transport } from "../../route/transport/index.js"
import { Finish, MediaEvent, StepFinish, Usage, type StreamEvent } from "../../schema/index.js"
import type { ProviderPackage } from "../../provider-package.js"

export const model = Provider.entrypoint(openai, { api: "openai-images" })

export type { Settings } from "../openai.js"

// Images endpoints return one JSON response, even when the caller consumes LLM.stream.
// Reuse the media route so authentication, multipart edits, timeouts, and decoding have one owner.
const transport = {
  id: "openai-images",
  prepare: (input) => Effect.succeed({ request: input.body, middleware: input.middleware }),
  execute: (prepared, _request, runtime) =>
    Effect.succeed({
      frames: Stream.fromEffect(
        prepared.request.model.route.kind === "queued"
          ? Effect.fail(ProviderShared.invalidRequest("OpenAI Images does not support queued generation"))
          : prepared.request.model.route.generate(prepared.request, (request) =>
              runtime.http.execute(request, prepared.middleware),
            ),
      ),
    }),
} satisfies Transport<
  ImageRequest,
  { readonly request: ImageRequest; readonly middleware?: HttpMiddleware },
  ImageResponse
>

export const languageModel: ProviderPackage.Definition<Settings & { readonly provider?: string }>["model"] = (modelID, settings) => {
  const { provider, ...connection } = settings
  const image = model(modelID, { apiKey: connection.apiKey, baseURL: connection.baseURL })
  const protocol = Protocol.make({
    id: "openai-images",
    body: {
      schema: ImageRequestSchema,
      from: Effect.fn("OpenAIImages.fromMessages")(function* (request) {
        // The Images API takes a prompt and explicit edit sources, not a conversation or agent instructions.
        const content = request.messages.findLast((message) => message.role === "user")?.content ?? []
        const prompt = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
        if (!prompt.trim()) return yield* ProviderShared.invalidRequest("Image generation requires a user prompt")

        return ({
          model: image,
          prompt,
          images: content.flatMap((part) => (part.type === "media" ? [part.media] : [])),
          providerOptions: request.providerOptions,
          headers: request.headers,
          http: request.http,
        })
      }),
    },
    stream: {
      event: Schema.instanceOf(ImageResponse),
      initial: () => undefined,
      step: (_state, response) => {
        const usage =
          response.usage?.type === "tokens"
            ? Usage.from({
                inputTokens: response.usage.input,
                outputTokens: response.usage.output,
                totalTokens: response.usage.total,
              })
            : undefined
        const finish = { reason: { normalized: "stop" as const }, usage, providerMetadata: response.providerMetadata }
        const events: StreamEvent[] = [
          ...response.images.map((media) => MediaEvent.make({ media })),
          StepFinish.make({ ...finish, index: 0 }),
          Finish.make(finish),
        ]

        return Effect.succeed([undefined, events] as const)
      },
    },
  })

  return Provider.make({
    id: provider ?? "openai",
    baseURL: "https://api.openai.com/v1",
    auth: Provider.apiKey("OPENAI_API_KEY"),
    apis: { language: Api.http({ name: "openai-images", kind: "language", protocol, path: "/images/generations", transport }) },
  })(connection).model(modelID)
}

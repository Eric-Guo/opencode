// This entry also adapts the Images API for language-model streams.
import { Effect, Schema, Stream } from "effect"
import { Api } from "../../api.js"
import { collectImageResponse, ImageResponse, type ImageRequest } from "../../image.js"
import { routeOf } from "../../media-model.js"
import { imagePath } from "../../protocols/openai-images.js"
import { ProviderShared } from "../../protocols/shared.js"
import type { ProviderPackage } from "../../provider-package.js"
import { Provider } from "../../provider.js"
import { Protocol } from "../../route/protocol.js"
import type { HttpMiddleware, Transport } from "../../route/transport/index.js"
import { FinishEvent, MediaEvent, StepFinishEvent, type StreamEvent } from "../../schema/index.js"
import { openai } from "../openai.js"

export type Settings = Provider.SettingsOf<typeof openai, "openai-images">
export const model = Provider.entrypoint(openai, { api: "openai-images" })

// Images endpoints return one JSON response, even when the caller consumes LLM.stream.
// Reuse the media route so authentication, multipart edits, timeouts, and decoding have one owner.
const transport = {
  id: "openai-images",
  prepare: (input) => {
    const path = input.endpoint.path
    const model = input.body.model
    const api = model.api.with({ path: typeof path === "string" ? path : path(input) })
    return Effect.succeed({ request: { ...input.body, model: { ...model, api } }, middleware: input.middleware })
  },
  execute: (prepared, request, runtime) => {
    const route = routeOf(prepared.request.model, collectImageResponse, request.apiKey)

    return Effect.succeed({
      frames: Stream.fromEffect(
        route.kind === "queued"
          ? Effect.fail(ProviderShared.invalidRequest("OpenAI Images does not support queued generation"))
          : route.generate(prepared.request, (request) => runtime.http.execute(request, prepared.middleware)),
      ),
    })
  },
} satisfies Transport<
  ImageRequest,
  { readonly request: ImageRequest; readonly middleware?: HttpMiddleware },
  ImageResponse
>

export const languageModel: ProviderPackage.Definition<Settings & { readonly provider?: string }>["model"] = (
  modelID,
  settings,
) => {
  const { provider, ...connection } = settings
  const image = model(modelID, { baseURL: connection.baseURL })
  const protocol = Protocol.make<ImageRequest, ImageResponse, ImageResponse, undefined>({
    id: "openai-images",
    // The media route maps the image options when it builds the JSON or multipart request.
    nativeKeys: [],
    nativeField: "native",
    body: {
      from: Effect.fn("OpenAIImages.fromMessages")(function* (request) {
        // The Images API takes a prompt and explicit edit sources, not a conversation or agent instructions.
        const content = request.messages.findLast((message) => message.role === "user")?.content ?? []
        const prompt = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
        if (!prompt.trim()) return yield* ProviderShared.invalidRequest("Image generation requires a user prompt")

        return {
          model: { ...image, auth: request.model.auth },
          prompt,
          images: content.flatMap((part) => (part.type === "media" ? [part.media] : [])),
          http: request.http,
        }
      }),
    },
    stream: {
      event: Schema.instanceOf(ImageResponse),
      initial: () => undefined,
      step: (_state, response) => {
        const finish = { reason: "stop" as const, usage: response.usage, native: response.native }
        const events: StreamEvent[] = [
          ...response.images.map((media) => MediaEvent.make({ media })),
          StepFinishEvent.make({ ...finish, index: 0 }),
          FinishEvent.make(finish),
        ]

        return Effect.succeed([undefined, events] as const)
      },
    },
  })

  return Provider.make({
    id: provider ?? "openai",
    baseURL: "https://api.openai.com/v1",
    auth: Provider.apiKey("OPENAI_API_KEY"),
    apis: {
      language: Api.http({
        name: "openai-images",
        kind: "language",
        protocol,
        path: ({ body }) => imagePath(body),
        transport,
      }),
    },
  })(connection).model(modelID)
}

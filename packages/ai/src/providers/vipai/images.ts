// VIPAI falls back to its configured endpoint when the supplied base URL is empty.
import { Config, Effect } from "effect"
import { VIPAIImages } from "../../protocols/vipai-images.js"
import { Provider } from "../../provider.js"
import { AIError, ProviderID } from "../../schema/index.js"

const vipai = Provider.make({
  id: "vipai",
  baseURL: Config.String("VIPAI_BASE_URL").pipe(
    Config.withDefault("https://new.vipai.me/v1"),
    Effect.mapError(
      (error) =>
        new AIError({
          reason: new AIError.ProviderConfiguration({ provider: ProviderID.make("vipai"), message: error.message }),
        }),
    ),
  ),
  auth: Provider.apiKey("VIPAI_API_KEY"),
  apis: { image: VIPAIImages.api },
})

export const model = (modelID: string, settings?: Provider.Settings) =>
  vipai({ ...settings, baseURL: settings?.baseURL || undefined }).image(modelID)

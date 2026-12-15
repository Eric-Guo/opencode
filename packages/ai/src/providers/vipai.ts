import { Config, Effect } from "effect"
import { VIPAIImages } from "../protocols/vipai-images.js"
import { Provider } from "../provider.js"
import { AIError, ProviderID } from "../schema/index.js"

const create = Provider.make({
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

export type Settings = Provider.SettingsOf<typeof create>

// VIPAI falls back to its configured endpoint when the supplied base URL is empty.
export const vipai = (settings?: Settings) => create({ ...settings, baseURL: settings?.baseURL || undefined })

export * as VIPAI from "./vipai.js"

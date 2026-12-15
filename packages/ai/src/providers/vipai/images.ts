import { Provider } from "../../provider.js"
import { vipai } from "../vipai.js"
export type Settings = Provider.SettingsOf<typeof vipai, "vipai-images">
export const model = Provider.entrypoint(vipai, { api: "vipai-images" })

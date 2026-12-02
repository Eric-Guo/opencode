export * as ConfigWebFetch from "./webfetch.js"

import { Schema } from "effect"

export const Provider = Schema.Literals(["direct", "kimi", "exa"])
export type Provider = typeof Provider.Type

export class Info extends Schema.Class<Info>("ConfigWebFetch.Info")({
  provider: Provider,
}) {}

export * as ConfigWebFetch from "./webfetch.js"

import type { Config } from "@opencode/schema/config"

export function selected(entries: readonly Config.Entry[]) {
  const entry = entries.findLast(
    (item): item is Config.Document => item.type === "document" && item.info.experimental?.webfetch !== undefined,
  )
  return entry?.info.experimental?.webfetch?.provider ?? "direct"
}

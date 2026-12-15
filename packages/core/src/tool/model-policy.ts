import type { Model } from "@opencode/schema/model"
import type { ConfigWebFetch } from "@opencode/schema/config/webfetch"

export interface ModelTools {
  readonly hidden: Set<string>
  readonly direct: Set<string>
}

export function modelTools(input: {
  readonly model?: Model.Info
  readonly websearch: boolean
  readonly webfetch: ConfigWebFetch.Provider
  readonly fullCodeMode: boolean
  /** A /btw side thread, the only place handoff works. */
  readonly side?: boolean
}): ModelTools {
  const hidden = new Set<string>()
  if (!input.side) hidden.add("handoff")
  if (!input.websearch) hidden.add("websearch")
  if (input.fullCodeMode) {
    hidden.add("glob")
    hidden.add("grep")
    // Raw fetch() covers direct HTTP. Hosted providers offer page extraction as a separate tool.
    if (input.webfetch === "direct") hidden.add("webfetch")
  }

  // GPT-5+ edits with patch; every other model edits with edit and write.
  if (input.model) {
    for (const name of usesPatch(input.model) ? ["edit", "write"] : ["patch"]) hidden.add(name)
  }

  return { hidden, direct: new Set<string>() }
}

function usesPatch(model: Model.Info) {
  const id = model.id.toLowerCase()
  const modelID = model.modelID.toLowerCase()
  return (
    (id.includes("gpt-") || modelID.includes("gpt-")) &&
    !id.includes("oss") &&
    !modelID.includes("oss") &&
    !id.includes("gpt-4") &&
    !modelID.includes("gpt-4")
  )
}

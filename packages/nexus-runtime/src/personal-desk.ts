import type { Conversation } from "@cybros/agent"

export const personalBot = "personal"
export const personalDeskSurface = "personal_desk"

export function isPersonalDesk(info: Conversation) {
  const bot = info.metadata["opencode.bot"] ?? info.metadata.rho_bot_public_id
  const surface = info.metadata["opencode.surface"] ?? info.metadata["rho.surface"]

  return surface === personalDeskSurface && (bot === undefined || bot === personalBot)
}

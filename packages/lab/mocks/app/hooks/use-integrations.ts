import type { IntegrationInfo } from "@opencode/client/promise"
import type { Accessor } from "solid-js"
import { useServer } from "@/runtime/server/current"
import { useIntegrations } from "../../../../app/src/providers/catalog/integrations"

export { useLabIntegrations as useIntegrations }

const integrations = [
  { id: "opencode", name: "OpenCode Zen", methods: [], connections: [] },
  { id: "opencode-go", name: "OpenCode Go", methods: [], connections: [] },
  { id: "openai", name: "OpenAI", methods: [], connections: [] },
  { id: "anthropic", name: "Anthropic", methods: [], connections: [] },
  { id: "google", name: "Google", methods: [], connections: [] },
  { id: "github-copilot", name: "GitHub Copilot", methods: [], connections: [] },
] satisfies IntegrationInfo[]

function useLabIntegrations(directory: Accessor<string | undefined> = () => undefined) {
  const server = useServer()

  if ("sdk" in server.ctx) return useIntegrations(directory)

  return {
    ready: () => true,
    list: () => integrations,
  }
}

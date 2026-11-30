import type { IntegrationInfo } from "@opencode/client/promise"

const integrations = [
  { id: "opencode", name: "OpenCode Zen", methods: [], connections: [] },
  { id: "opencode-go", name: "OpenCode Go", methods: [], connections: [] },
  { id: "openai", name: "OpenAI", methods: [], connections: [] },
  { id: "anthropic", name: "Anthropic", methods: [], connections: [] },
  { id: "google", name: "Google", methods: [], connections: [] },
  { id: "github-copilot", name: "GitHub Copilot", methods: [], connections: [] },
] satisfies IntegrationInfo[]

export function useIntegrations() {
  return {
    ready: () => true,
    list: () => integrations,
  }
}

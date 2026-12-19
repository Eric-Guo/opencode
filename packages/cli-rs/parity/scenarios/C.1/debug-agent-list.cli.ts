// The built-in agents can be visible before the configured agents on a cold location.
import { defineCli } from "../../cli/run"
import type { Logged } from "../../lib/fake-server"

const location = { directory: "/work" }
const agents = [{ id: "build" }, { id: "configured" }]
const ready = (requests: Logged[]) => requests.filter((entry) => entry.path === "/api/plugin").length > 1

export default defineCli({
  args: ["debug", "agents"],
  server: {
    routes: [
      {
        path: "/api/plugin",
        json: (_: Logged, requests: Logged[]) => ({
          location,
          data: (ready(requests) ? ["opencode.agent", "opencode.config.agent"] : ["opencode.agent"]).map((id) => ({
            id,
            source: { type: "builtin" },
            state: { status: "active" },
            features: { server: true },
          })),
        }),
      },
      {
        path: "/api/agent",
        json: (_: Logged, requests: Logged[]) => ({ location, data: ready(requests) ? agents : agents.slice(0, 1) }),
      },
    ],
  },
  validate(record) {
    if (record.exit !== 0 || record.stdout !== JSON.stringify(agents, null, 2) + "\n") return "missing configured agent"
  },
})

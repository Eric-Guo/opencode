import { command } from "../../cli/client"
import { defineCli } from "../../cli/run"
import type { Logged } from "../../lib/fake-server"
import { env, info, register } from "../C.8/fixture"

const location = { directory: "/work" }
const plugin = { id: "opencode.config.agent", source: { type: "builtin" }, state: { status: "active" }, features: {} }
const agents = [
  { id: "other", name: "build" },
  { id: "build", name: "Builder", extra: { enabled: true } },
]
const tools = { read: true, disabled: false }
const result = { output: { ok: true }, content: [{ type: "text", text: "read once" }] }
const path = "/api/experimental/debug/agent/build/tool"

export function agent(args: string[], expected: { error: string } | { input: object } | "details") {
  return defineCli({
    args,
    // debug agent looks up a registered owner. It has no --server flag.
    command: (side) => command(side, ["debug", "agent", ...args]),
    env,
    setup: register,
    stderrLines: 1,
    server: {
      version: false,
      routes: [
        info([]),
        {
          path: "/api/plugin",
          json: (_: Logged, requests: Logged[]) => ({
            location,
            data: requests.filter((entry) => entry.path === "/api/plugin").length > 1 ? [plugin] : [],
          }),
        },
        {
          path: "/api/agent",
          json: (_: Logged, requests: Logged[]) => ({
            location,
            data: requests.filter((entry) => entry.path === "/api/plugin").length > 1 ? agents : [],
          }),
        },
        {
          path,
          // A cold location can gain tools after plugin discovery. The command uses the first snapshot.
          json: (_: Logged, requests: Logged[]) => ({
            location,
            data: requests.filter((entry) => entry.path === path).length > 1 ? { ...tools, unknown: true } : tools,
          }),
        },
        { method: "POST", path: path + "/read", json: { location, data: result } },
      ],
    },
    validate(record) {
      const writes = record.requests.writes
      if (record.requests.reads.some((line) => line.includes("(unmatched)"))) return "unexpected service request"
      if (expected !== "details" && "error" in expected) {
        if (writes.length || record.stdout || record.exit !== 1 || record.stderr !== "Error: " + expected.error)
          return "expected refusal without executing a tool: " + expected.error
        return
      }
      if (record.exit !== 0 || record.stderr) return "debug agent failed"
      if (expected === "details") {
        if (writes.length || record.stdout !== JSON.stringify({ ...agents[1], tools }, null, 2) + "\n")
          return "expected the ID match, its original fields and the complete tool map"
        return
      }
      if (
        writes.length !== 1 ||
        !writes[0].startsWith("POST " + path + "/read?") ||
        !writes[0].endsWith(" " + JSON.stringify(expected.input))
      )
        return "expected one exact tool payload"
      if (record.stdout !== JSON.stringify({ tool: "read", input: expected.input, result }, null, 2) + "\n")
        return "unexpected tool output"
    },
  })
}

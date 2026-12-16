import { defineCli } from "../../cli/run"
import { nowMask, server } from "./fixture"

export default defineCli({
  args: ["run", "--message-id", "invalid", "--format", "json", "hello"],
  env: { OPENCODE_TS_BIN: "/nonexistent/opencode-ts" },
  server: server(),
  masks: [nowMask],
  validate(record) {
    if (record.exit !== 1 || !record.stdout.includes("Schema validation failed")) return "expected a message ID error"
    if (record.requests.writes.some((line) => line.includes("/prompt "))) return "invalid ID reached prompt admission"
  },
})

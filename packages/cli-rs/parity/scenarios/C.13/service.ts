import path from "node:path"
import { command } from "../../cli/client"
import { defineCli } from "../../cli/run"

const backend = path.join(import.meta.dir, "fail-service.ts")
export const registration = "home/.local/state/opencode/service-local.json"

export function failedService(restart: boolean) {
  return defineCli({
    args: [],
    command: (side) => command(side, [], backend),
    env: { OPENCODE_CHANNEL: "local", OPENCODE_TS_BIN: backend },
    // Compare the reason, exit code and child's diagnostic, excluding the TS stack (C40).
    stderrLines: 3,
    collect: [registration],
    validate(record) {
      const reason = restart ? "Restarting background server (version mismatch)..." : "Starting background server..."
      if (
        record.exit !== 1 ||
        record.signal ||
        !record.stderr.startsWith(reason) ||
        !record.stderr.endsWith("serve failed")
      )
        return "expected a failed server child after " + reason
      if (record.files?.[registration] !== null) return "stale service registration"
    },
  })
}

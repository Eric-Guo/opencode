import { defineCli } from "../../cli/run"
import { script } from "../C.8/fixture"
import { env } from "./ts"

// Mode and binding conflicts must be reported before the owner touches the sharing directory.
const foreground = "Workspace sharing requires foreground serve, without --service or --stdio"
const cases = [
  { args: ["--workspace-sharing", " "], error: "--workspace-sharing requires a nonempty absolute directory" },
  { args: ["--workspace-sharing=relative"], error: "Use an absolute normalized sharing directory" },
  { args: ["--workspace-sharing", "share", "--service", "--allow-remote-audio"], error: foreground },
  { args: ["--workspace-sharing", "share", "--stdio", "--no-allow-remote-audio"], error: foreground },
  {
    args: ["--workspace-sharing", "share", "--hostname", "0.0.0.0", "--allow-remote-audio"],
    error: "Workspace sharing only exposes owner-local loopback HTTP",
  },
]

export default defineCli({
  args: [],
  env,
  command: script(cases.map((item) => ["serve", ...item.args])),
  validate(record) {
    if (record.exit !== 0 || record.stdout !== "exit 1\n".repeat(cases.length)) return "expected each serve to fail"
    const errors = record.stderr
      .split("\n")
      .filter((line) => line.includes("Error: ") && !line.startsWith("UnknownError:"))
    const mismatch = cases.find((item, i) => !errors[i]?.endsWith(item.error))
    if (mismatch) return "expected " + mismatch.error
  },
})

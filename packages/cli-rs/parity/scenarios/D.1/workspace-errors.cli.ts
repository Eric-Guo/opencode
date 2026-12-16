import { defineCli } from "../../cli/run"
import { script } from "../C.8/fixture"
import { env } from "./ts"

// All of these fail before a client can open a spool, resolve a server or read an attachment.
const shared = ["--workspace-sharing", "/unused"]
const cases = [
  ...[["--message-id", "msg_step_4"], ["--continue"], ["--session", "ses_test"], ["--fork"], ["--file", "x"]].map(
    (flags) => ({ args: ["run", ...shared, ...flags], error: "does not support" }),
  ),
  ...[["run"], ["session", "list"]].flatMap((cmd) =>
    [["--standalone"], ["--server", "http://127.0.0.1:1"]].map((flags) => ({
      args: [...cmd, ...shared, ...flags],
      error: "cannot be combined",
    })),
  ),
  { args: ["run", "--detach"], error: "require --workspace-sharing" },
  { args: ["run", "--request-id", "task-id"], error: "require --workspace-sharing" },
  { args: ["task", "status", "task-id"], error: "require --workspace-sharing" },
]

export default defineCli({
  args: [],
  env,
  command: script(cases.map((item) => item.args)),
  timeout: 60_000,
  validate(record) {
    if (record.exit !== 0 || record.stdout !== "exit 1\n".repeat(cases.length)) return "expected each command to fail"
    const errors = record.stderr.trimEnd().split("\n")
    const mismatch = cases.find((item, i) => !errors[i]?.includes(item.error))
    if (mismatch) return "expected " + mismatch.error + " for " + mismatch.args.join(" ")
  },
})

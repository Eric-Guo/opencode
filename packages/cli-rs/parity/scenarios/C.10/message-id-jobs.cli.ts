import { defineCli } from "../../cli/run"
import { job, jobs, old, woken } from "./background.cli"
import { server, textStep } from "./fixture"

// A finite job holds the prompt open. Only its new persistent sibling is stopped on exit.
const shell = { ...job, id: "sh_2", shellID: "sh_2", persistent: true }
const cancel = "/api/experimental/job/sh_2/cancel"
export default defineCli({
  args: ["run", "--message-id", "msg_step_4", "hello"],
  env: { OPENCODE_TS_BIN: "/nonexistent/opencode-ts" },
  server: server({
    events: () => textStep("Started the job."),
    routes: [
      jobs((count) => [{ ...old, persistent: true }, shell, ...(count === 1 ? [job] : [])]),
      { method: "POST", path: cancel, status: 204 },
    ],
  }),
  late: { after: "waiting for 1 background job", events: woken },
  validate(record) {
    const cancelled = record.requests.writes.filter((entry) => entry.includes("/cancel"))
    if (record.exit !== 0 || !record.stdout.includes("Job finished.")) return "did not wait for the finite job"
    if (cancelled.length !== 1 || !cancelled[0].startsWith("POST " + cancel)) return "wrong persistent shell cleanup"
  },
})

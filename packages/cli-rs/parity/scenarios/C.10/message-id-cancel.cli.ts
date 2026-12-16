import { defineCli } from "../../cli/run"
import { server } from "./fixture"

const wait = "/api/experimental/session/ses_run/wait"
const cancel = "/api/session/ses_run/inbox/msg_step_4"
export default defineCli({
  args: ["run", "--message-id=msg_step_4", "hello"],
  env: { OPENCODE_TS_BIN: "/nonexistent/opencode-ts" },
  server: server({
    delivered: false,
    end: null,
    routes: [
      {
        method: "POST",
        path: wait,
        status: 204,
        delay: (_entry, requests) => (requests.some((entry) => entry.path === cancel) ? 0 : 20_000),
      },
      { method: "DELETE", path: cancel, status: 204 },
      { method: "POST", path: "/api/session/ses_run/interrupt", json: { interrupted: true } },
    ],
  }),
  signal: { after: wait, name: "SIGINT" },
  validate(record) {
    if (record.exit !== 130 || !record.requests.writes.includes(`DELETE ${cancel}`))
      return "expected cancellation of the supplied inbox ID and exit 130"
  },
})

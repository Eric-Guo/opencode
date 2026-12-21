import { defineCli } from "../../cli/run"
import { assistant, server } from "./fixture"

// The underscore keeps this caller-chosen identity visible through P-CLI's random ID normalization.
// Only history can supply the answer. Reconciliation must stop at this exact user message.
const id = "msg_step_4"
const words = ["--workspace-sharing", "--request-id", "--detach"]
export default defineCli({
  args: ["run", "--message-id", id, "--", ...words],
  env: { OPENCODE_TS_BIN: "/nonexistent/opencode-ts" },
  server: server({
    delivered: false,
    end: null,
    routes: [
      {
        path: "/api/session/ses_run/message",
        json: {
          data: [
            { id: "msg_idle", type: "idle", sessionID: "ses_run", outcome: "succeeded", time: { created: 21 } },
            assistant([{ type: "text", text: "Stored answer" }]),
            { id, type: "user", sessionID: "ses_run", text: words.join(" "), time: { created: 3 } },
            assistant([{ type: "text", text: "Earlier answer" }], { id: "msg_old" }),
          ],
          cursor: {},
        },
      },
    ],
  }),
  validate(record) {
    const prompts = record.requests.writes.filter((line) => line.startsWith("POST /api/session/ses_run/prompt "))
    if (prompts.length !== 1 || !prompts[0].includes(`"id":"${id}"`))
      return "expected one admission with the supplied ID"
    if (!prompts[0].includes(`"text":"${words.join(" ")}"`)) return "expected literal workspace flags after --"
    if (!prompts[0].includes('"client":"<client>"')) return "expected the submitting CLI's identity"
    if (record.exit !== 0 || record.stdout.trim() !== "Stored answer") return "expected only this prompt's answer"
  },
})

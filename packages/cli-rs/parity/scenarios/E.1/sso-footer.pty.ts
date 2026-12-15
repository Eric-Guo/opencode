import { definePty } from "../../pty/run"
import { home } from "../E.18a/channel.pty"

export default definePty({
  ...home,
  rows: 15,
  env: { THAPE_SSO_USER_NAME: "Demo Member", OPENCODE_CHANNEL: "local" },
  steps: [
    { until: { screen: "Demo Member" }, settle: 800, checkpoint: "home", timeout: 30_000 },
    { keys: "\x03", until: { exit: true } },
  ],
})

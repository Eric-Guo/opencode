// Keep default flags and zero attachments, then wrap the 19-action selector to its last entry.
import { definePty } from "../../pty/run"
import { enter, first, press } from "../C.5/keys"

export default definePty({
  args: ["nexus", "--wizard"],
  steps: [
    first("(--raw)?", "raw"),
    ...Array.from({ length: 18 }, () => ({ keys: enter, settle: 100 })),
    press(enter, "action", "Set Action?"),
    press("y", "status", "status"),
    press("\x1b[A", "run", "web-fetch"),
    press("\x03", "cancelled", "Wizard cancelled."),
  ],
  exits: true,
})

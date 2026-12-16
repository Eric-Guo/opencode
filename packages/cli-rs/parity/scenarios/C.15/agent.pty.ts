// Build the command, then decline so the wizard never starts a managed service.
import { definePty } from "../../pty/run"
import { down, enter, first, press, right } from "../C.5/keys"

export default definePty({
  args: ["debug", "--wizard"],
  steps: [
    first("Command", "command"),
    press(down.repeat(4), "agent"),
    press(enter, "tool", "(--tool)?"),
    press("y", "tool-input", "(--tool) ›"),
    press("read" + enter, "params", "(--params)?"),
    press("y", "params-input", "(--params) ›"),
    press('{"path":"a b"}' + enter, "name", "Name ›"),
    press("Builder" + enter, "ready", "Run this command?"),
    press(right, "no"),
    press(enter, "declined"),
  ],
  exits: true,
})

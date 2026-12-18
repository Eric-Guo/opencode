// With no session to continue, the prompt stays editable. At 15 rows neither footer reserves a blank row (Q01).
import { defineSim, started } from "../../sim/scenario"

export default defineSim({
  height: 15,
  args: ["--continue", "--prompt", "Unsent draft"],
  model: [],
  steps: [...started("Unsent draft"), { type: "!" }, { checkpoint: "edited", until: "Unsent draft!" }],
})

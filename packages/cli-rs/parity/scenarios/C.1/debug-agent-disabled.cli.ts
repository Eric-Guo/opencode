import { agent } from "./agent"

export default agent(["build", "--tool", "disabled", "--params", "invalid"], {
  error: "Tool disabled is disabled for agent build",
})

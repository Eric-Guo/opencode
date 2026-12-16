import { agent } from "./agent"

export default agent(["build", "--tool", "read", "--params", "{path:'x'}"], {
  error: "Tool params must be a JSON object.",
})

import { agent } from "./agent"

export default agent(["build", "--tool", "read", "--params", "[]"], {
  error: "Tool params must be a JSON object.",
})

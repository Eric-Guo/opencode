import { agent } from "./agent"

export default agent(["absent", "--tool", "read"], { error: "Agent absent not found" })

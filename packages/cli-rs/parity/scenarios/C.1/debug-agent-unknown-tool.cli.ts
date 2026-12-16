import { agent } from "./agent"

export default agent(["build", "--tool", "unknown"], { error: "Tool unknown not found for agent build" })

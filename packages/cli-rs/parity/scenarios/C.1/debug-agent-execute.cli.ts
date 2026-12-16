import { agent } from "./agent"

const input = { path: "a file", nested: [null, 2.5, { visible: true }] }
export default agent(["Builder", "--tool", "read", "--params", JSON.stringify(input)], { input })

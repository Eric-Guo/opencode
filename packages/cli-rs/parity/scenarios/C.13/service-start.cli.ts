// A missing service starts a child, whose startup error must reach the client.
import { failedService } from "./service"

export default failedService(false)

// `pair` against the registered service: links for every server URL, a QR code of the reachable ones, and the
// SSH hint on stderr because the service listens on a loopback address.
import { defineCli } from "../../cli/run"
import { info, pairRoute } from "../C.8/fixture"
import { localPair } from "./pair"

export default defineCli({
  ...localPair,
  server: { version: false, routes: [info(["http://127.0.0.1:4096", "http://192.168.1.20:4096"]), pairRoute] },
})

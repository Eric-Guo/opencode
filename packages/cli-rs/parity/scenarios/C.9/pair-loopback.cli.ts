// `pair` when every URL is a loopback address: no QR code. The expiry rounds to whole minutes.
import { defineCli } from "../../cli/run"
import { info } from "../C.8/fixture"
import { localPair } from "./pair"

export default defineCli({
  ...localPair,
  server: {
    version: false,
    routes: [
      info(["http://localhost:4096", "http://[::1]:4096"]),
      { method: "POST", path: "/api/pair", json: { code: "PAIRCODE42", expires_in: 150 } },
    ],
  },
})

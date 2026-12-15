import { defineCli } from "../../cli/run"
import { env, only, register } from "../C.8/fixture"

// P-CLI already normalizes the remote loopback address. Match the local port only in the
// forward and the following hint, and require both to name the same port on every platform.
export const localPair = defineCli({
  args: [],
  command: only(["pair"]),
  env,
  setup: register,
  masks: [
    {
      pattern: /ssh -L (\d+)(:127\.0\.0\.1:<port> <host>\r?\n  If port )\1 is busy locally/g,
      replacement: "ssh -L <port>$2<port> is busy locally",
    },
  ],
  validate(record) {
    if (record.exit !== 0 || !record.stderr.includes("If port <port> is busy locally"))
      return "expected matching SSH forwarding and hint ports"
  },
})

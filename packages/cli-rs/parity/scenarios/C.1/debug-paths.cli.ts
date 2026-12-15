// `debug paths`: every global path from the sandbox's XDG roots. The database name depends on the
// channel, which TS embeds at build time (`local` from source) and Rust reads at run time; turning
// channel databases off selects the fork's shared database on both sides.
import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths"],
  env: { OPENCODE_DISABLE_CHANNEL_DB: "1" },
  validate(record) {
    if (record.exit !== 0 || !record.stdout.includes("/opencode/opencode-eric_dev.db\n")) return "wrong shared database"
  },
})

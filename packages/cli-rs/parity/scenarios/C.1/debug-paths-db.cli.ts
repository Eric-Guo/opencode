// `debug paths db` with a relative `OPENCODE_DB`, which resolves against the data directory.
import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths", "db"],
  env: { OPENCODE_DB: "../custom/./my.db", OPENCODE_DISABLE_CHANNEL_DB: "true" },
  validate(record) {
    if (record.exit !== 0 || !record.stdout.endsWith("/share/custom/my.db\n")) return "OPENCODE_DB override ignored"
  },
})

import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths", "db"],
  env: { OPENCODE_DB: ":memory:" },
  validate(record) {
    if (record.exit !== 0 || record.stdout !== ":memory:\n") return "resolved :memory: as a file"
  },
})

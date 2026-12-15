import { defineCli } from "../../cli/run"

export default defineCli({
  args: ["debug", "paths"],
  env: { OPENCODE_CHANNEL: "local", OPENCODE_CONFIG_DIR: "  ./bundled config  " },
  collect: ["home/.local/state/opencode/service-local.json"],
  validate(record) {
    if (record.exit !== 0 || !record.stdout.includes("/opencode/opencode-local.db\n")) return "wrong local database"
    if (!/^config +\.\/bundled config$/m.test(record.stdout)) return "wrong config directory"
    if (record.files?.["home/.local/state/opencode/service-local.json"] !== null) return "started a service"
  },
})

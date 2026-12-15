# C09: the database name in `debug paths`

[TypeScript](../../../cli/src/database-path.ts) embeds the channel at build time. Rust uses
`OPENCODE_CHANNEL` at runtime, then the compiled channel, then `latest`. Set it to the backend's channel when comparing
a source build (`local`) or a preview. Neither diagnostic opens or migrates a database.

- An explicit `OPENCODE_DB` takes precedence. Both clients preserve `:memory:` and resolve other values
  against the data directory, including an empty string.
- `latest`, `dev`, `beta`, `next` and `prod` use `opencode-eric_dev.db`. Setting
  `OPENCODE_DISABLE_CHANNEL_DB` to `1` or `true` selects that same file on any channel.
- Other channels use `opencode-<channel>.db`, replacing each UTF-16 unit outside `[a-zA-Z0-9._-]`
  with `-`. A source build prints `opencode-local.db`.

The P-CLI cases in `C.1/debug-paths*` check the shared and local defaults, a relative override and
in-memory storage. The desktop launch test compares the reported path with the selected TS executable.

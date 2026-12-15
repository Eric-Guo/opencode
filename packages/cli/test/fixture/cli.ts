import path from "node:path"

const cli = path.join(import.meta.dir, "../..")

// Bun resolves bunfig preloads from the child's working directory, which is outside the workspace.
export const opencode = [
  process.execPath,
  "--no-install",
  `--preload=${Bun.resolveSync("@opentui/solid/preload", cli)}`,
  path.join(cli, "src/index.ts"),
]

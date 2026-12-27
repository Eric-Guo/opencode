# Source from Bash. Keep the toolchain outside the monorepo and its lockfile.
sigma_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
sigma_bun=$(sed -n 's/.*"packageManager": "bun@\([^"]*\)".*/\1/p' "$sigma_root/package.json")
sigma_node=$(sed -n 's/^export const NODE_VERSION = "\([^"]*\)".*/\1/p' "$sigma_root/packages/cli/script/node-version.ts")
sigma_tools=${XDG_CACHE_HOME:-$HOME/.cache}/sigma-public/$sigma_bun-$sigma_node
export PATH="$sigma_tools/node_modules/@oven/bun-linux-x64/bin:$sigma_tools/node_modules/node-linux-x64/bin:$sigma_tools/desktop/usr/bin:$PATH"
export NODE_BIN="$sigma_tools/node_modules/node-linux-x64/bin/node"
export NODE_USE_SYSTEM_CA=1
if [[ -n ${HTTPS_PROXY:-${https_proxy:-}} ]]; then export NODE_USE_ENV_PROXY=1; fi

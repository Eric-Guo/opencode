#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
source script/sigma-public/env.sh
for tool in git npm make g++ python3; do
  command -v "$tool" >/dev/null || { echo "Install $tool or run bootstrap with apt access" >&2; exit 1; }
done
if [[ ! -x $NODE_BIN || ! -x $sigma_tools/node_modules/@oven/bun-linux-x64/bin/bun ]]; then
  npm install --prefix "$sigma_tools" --no-fund --no-audit --ignore-scripts --registry=https://registry.npmjs.org \
    "@oven/bun-linux-x64@$sigma_bun" "node-linux-x64@$sigma_node"
fi
if [[ $(bun --version) != "$sigma_bun" || $(node -v) != "v$sigma_node" ]]; then
  echo "Expected Bun $sigma_bun and Node $sigma_node in $sigma_tools" >&2
  exit 1
fi
bash script/sigma-public/checkout.sh
bun install --frozen-lockfile
workspaces=$(bun pm ls 2>&1)
renderers=()
while read -r name _; do renderers+=("packages/$name"); done <script/sigma-public/worktrees.txt
for dir in "${renderers[@]}" packages/{7777,desktop-bridge,desktop-electron,desktop-tab,nexus-runtime,thape,thape-web/{app,gui-plugins,lab,patchmark,session-ui}}; do
  name=$(node -p "require('./$dir/package.json').name")
  grep -Fq "$name@workspace:$dir" <<<"$workspaces" || { echo "Unresolved $dir" >&2; exit 1; }
  echo "$name -> $dir"
done
(cd packages/desktop-tab && bun -e 'import {loadDesktopTabs} from "./src/main/desktop-tabs"; console.log(loadDesktopTabs("../../script/sigma-public").map(t => t.id))')
(cd packages/desktop-electron && bun run install-electron)
echo 'Ready. Run source script/sigma-public/env.sh in your shell.'

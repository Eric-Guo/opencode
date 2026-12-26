#!/bin/bash
set -euo pipefail

pkg=$(node -p 'require("./package.json").packageManager')
# A failed optional download leaves npm's Bun installer without a binary on the runner.
if [[ $(node -p process.arch) == x64 ]]; then
  npm install --global --no-fund --no-audit --omit=optional "$pkg" "@oven/bun-linux-x64@${pkg#bun@}"
else
  npm install --global "$pkg"
fi
test "bun@$(bun --version)" = "$pkg"

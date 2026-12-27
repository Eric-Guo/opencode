#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$sigma_root/packages/desktop-tab"
# Scope public defaults to this process. Never supply a fallback to release scripts.
if [[ -z ${OPENCODE_CONFIG_DIR:-} ]]; then
  profile=$(mktemp -d)
  trap 'rm -rf -- "$profile"' EXIT
  cp "$sigma_root/script/sigma-public/sigmaagents.jsonc" "$profile/"
  export OPENCODE_CONFIG_DIR=$profile
fi
export SIGMA_AES_128_ECB_KEY=${SIGMA_AES_128_ECB_KEY:-$(node -p "require('node:crypto').randomBytes(12).toString('base64')")}
bun dev "$@"

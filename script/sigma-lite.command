#!/bin/sh
set -eu
umask 077
desktop="$HOME/Library/Application Support/ai.opencode.desktop"
if [ -d "$desktop/accounts" ]; then
  desktop="$desktop/accounts/active"
fi
root="$desktop/managed"
resources=$(cd "$(dirname "$0")" && pwd -P)
stage="$resources/sigma-lite"
launch_lite() {
  exec /usr/bin/env -i HOME="$HOME" TMPDIR="$root/cache" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    LANG=en_US.UTF-8 SHELL=/bin/sh "$stage/node" "$stage/sigma-lite.mjs" "$root" "$@"
}

if [ "${1:-}" = --reset-account ]; then
  launch_lite --reset-account
fi

if [ "${1:-}" = --logout ]; then
  launch_lite --logout
fi

if [ -f "$root/owner" ]; then
  launch_lite
fi

# Only the account host may read a login shell export or publish an enrollment.
if [ ! -f "$root/legacy-closed" ] && [ ! -f "$root/../.thape-sso-bearer-api-key" ]; then
  if "$resources/../MacOS/SigmaAgents" --sigma-lite-enroll && [ -f "$root/owner" ]; then
    launch_lite
  fi
fi

echo "Open SigmaAgents and sign in first."
exit 78

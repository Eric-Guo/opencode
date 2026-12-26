#!/bin/sh
set -eu
umask 077
root="$HOME/Library/Application Support/ai.opencode.desktop/managed"
resources=$(cd "$(dirname "$0")" && pwd -P)
stage="$resources/sigma-lite"
if [ ! -f "$root/owner" ] && [ "${1:-}" != --logout ]; then
  # Let the packaged account host verify and store the first login. Keep
  # the supervisor and Rune on their original isolated environment.
  if [ -f "$root/legacy-closed" ] || [ -f "$root/../.thape-sso-bearer-api-key" ] ||
    ! "$resources/../MacOS/SigmaAgents" --sigma-lite-enroll || [ ! -f "$root/owner" ]; then
    echo "Open SigmaAgents and sign in first."
    exit 78
  fi
fi
exec /usr/bin/env -i HOME="$HOME" TMPDIR="$root/cache" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  LANG=en_US.UTF-8 SHELL=/bin/sh "$stage/node" "$stage/sigma-lite.mjs" "$root" "${1:-}"

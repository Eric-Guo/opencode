#!/bin/sh
set -eu
umask 077
root="$HOME/.sigmaagents-qa"
stage="$(cd "$(dirname "$0")" && pwd -P)/SigmaAgents QA.app/Contents/Resources/sigma-lite"
if [ ! -d "$root/desktop" ]; then
  echo "Open SigmaAgents QA and sign in first."
  exit 78
fi
exec /usr/bin/env -i HOME="$root" CFFIXED_USER_HOME="$root" TMPDIR="$root/cache" \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=en_US.UTF-8 SHELL=/bin/sh \
  "$stage/node" "$stage/sigma-lite.mjs" "$root" "${1:-}"

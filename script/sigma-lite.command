#!/bin/sh
set -eu
umask 077
resources=$(cd "$(dirname "$0")" && pwd -P)
stage="$resources/sigma-lite"
action=--shortcut
case "${1-}" in
  --logout|--reset-account) action=$1 ;;
  "") ;;
  *) exit 78 ;;
esac

set -- /usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  LANG=en_US.UTF-8 SHELL=/bin/sh "$stage/node" "$stage/sigma-lite.mjs"
if [ "$action" != --shortcut ]; then
  exec "$@" "$action"
fi

# Only the first managed launch can request the account host.
status=0
"$@" --shortcut || status=$?
[ "$status" -eq 76 ] || exit "$status"
"$resources/../MacOS/SigmaAgents" --sigma-lite-enroll
exec "$@" --attach

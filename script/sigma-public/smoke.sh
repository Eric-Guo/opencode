#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$sigma_root/packages/desktop-tab"
# Use a disposable keyring for Electron safeStorage, isolated from the real login session.
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
export HOME=$profile XDG_RUNTIME_DIR=$profile XDG_CURRENT_DESKTOP=GNOME
export XDG_CONFIG_HOME=$profile/config XDG_DATA_HOME=$profile/data XDG_CACHE_HOME=$profile/cache
unset GNOME_KEYRING_CONTROL
if [[ -d $sigma_tools/desktop/usr/lib ]]; then
  export LD_LIBRARY_PATH="$sigma_tools/desktop/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
xvfb-run -a dbus-run-session -- bash -eu -c '
  node -p "require(\"node:crypto\").randomUUID()" | gnome-keyring-daemon --unlock --components=secrets
  exec bun run test:electron
'

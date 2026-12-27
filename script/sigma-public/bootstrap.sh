#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo "Requires Linux x86_64" >&2; exit 1; }

source script/sigma-public/env.sh
# The managed desktop image has build tools and GTK but no sudo.
if (( EUID == 0 )) || command -v sudo >/dev/null; then
  elevate=()
  if (( EUID )); then elevate=(sudo); fi
  source /etc/os-release
  deps=(git ca-certificates build-essential python3 pkg-config unzip
        xvfb xauth dbus-daemon gnome-keyring libsecret-1-0 libnss3 libgtk-3-0 libgbm1 libasound2 libxss1)
  if ! command -v npm >/dev/null; then deps+=(nodejs npm); fi
  for i in "${!deps[@]}"; do
    case ${deps[i]} in
      libgtk-3-0|libasound2)
        if [[ $ID == debian && ${VERSION_ID%%.*} -ge 13 || $ID == ubuntu && ${VERSION_ID%%.*} -ge 24 ]]; then deps[i]+=t64; fi ;;
    esac
  done
  if ! dpkg-query -W -f='${db:Status-Status}\n' "${deps[@]}" 2>/dev/null | grep -cx installed | grep -qx "${#deps[@]}"; then
    "${elevate[@]}" apt-get update
    "${elevate[@]}" apt-get install -y --no-install-recommends "${deps[@]}"
  fi
elif grep -qx 'VERSION_CODENAME=trixie' /etc/os-release; then
  # The unprivileged Codex desktop already supplies X11, libsecret and D-Bus.
  mkdir -p "$sigma_tools"
  extract() {
    local archive="$sigma_tools/${1##*/}"
    curl -fsSL --retry 3 "https://deb.debian.org/debian/pool/main/$1" -o "$archive"
    echo "$2  $archive" | sha256sum -c -
    dpkg-deb -x "$archive" "$sigma_tools/desktop"
  }
  if ! command -v Xvfb >/dev/null; then
    extract x/xorg-server/xvfb_21.1.16-1.3+deb13u4_amd64.deb 893d87bf159b6de077a929fc796a73c39f837d45310b2076e3eeebebb80552b6
  fi
  if ! command -v gnome-keyring-daemon >/dev/null; then
    extract g/gcr/libgck-1-0_3.41.2-3_amd64.deb dd2d940427cf3215e8aa23647c2524d347597d72d723a292402d741936fe92f9
    extract g/gcr/libgcr-base-3-1_3.41.2-3_amd64.deb 2025724cb3df76d020c61d07d77d674df1f7d502db939cde7bed9d45a3b12923
    extract g/gnome-keyring/gnome-keyring_48.0-1_amd64.deb efcfab150b9841aecfe5311e3987bfcba73ac7cbc72e157529f0f8cc6281f8ce
  fi
fi
exec bash script/sigma-public/maintain.sh

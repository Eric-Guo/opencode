#!/bin/bash
# Shared by GitLab and the disposable OrbStack checkout. Run inside the Linux amd64 job.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]]
[[ $(git rev-parse HEAD) == "${CI_COMMIT_SHA:?}" ]]
# The runner and Docker copy can leave nested Git checkouts owned by a different UID.
for dir in packages/{7777,desktop-bridge,desktop-tab,desktop-electron,thape-web,nexus-runtime,nexus-ui,plm-meeting} resources/thape-config; do
  git config --global --add safe.directory "$PWD/$dir"
done
[[ $(git -C packages/nexus-ui rev-parse HEAD) == "${NEXUS_UI_REV:?}" ]]
[[ $(git -C packages/plm-meeting rev-parse HEAD) == "${PLM_MEETING_REV:?}" ]]
: "${SIGMA_AES_128_ECB_KEY:?Missing SigmaAgents build key}"
# Select the eric_dev native packaging path even for GitLab's detached MR and tag checkouts.
export OPENCODE_BUILD_BRANCH=eric_dev
export XWIN_CACHE_DIR="$HOME/.cache/cargo-xwin"

# Match release-cli-rs.yml. Rosetta fails to run Zig's generated x64 build helper.
# OrbStack can run the static Linux ARM compiler inside the same amd64 container.
case "${SIGMA_ZIG_HOST:-x86_64}" in
  x86_64) digest=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a ;;
  aarch64) digest=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795 ;;
  *) exit 1 ;;
esac
zig="zig-${SIGMA_ZIG_HOST:-x86_64}-linux-0.17.1"
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
curl -fsSL --retry 3 "https://ziglang.org/download/0.17.1/$zig.tar.xz" -o "$tools/zig.tar.xz"
echo "$digest  $tools/zig.tar.xz" | sha256sum -c -
tar -xJf "$tools/zig.tar.xz" -C "$tools"
# Ubuntu's clang package can omit the Windows driver name.
if ! command -v clang-cl >/dev/null; then ln -s "$(command -v clang)" "$tools/clang-cl"; fi
export PATH="$tools:$tools/$zig:$PATH"
clang-cl --version
(
  cd packages/desktop
  rustup target add x86_64-pc-windows-msvc || (unset RUSTUP_DIST_SERVER; rustup target add x86_64-pc-windows-msvc)
  cargo install --locked cargo-xwin --version 0.25.0
  cargo xwin cache xwin
)
# Scope the mirror fallback to this build, leaving Cargo.lock and global Git settings intact.
SIGMA_GIT=$(command -v git)
export SIGMA_GIT
install -m 755 .gitlab/sigma-git.sh "$tools/git"
bash script/build-sigma-desktop.sh windows-x64

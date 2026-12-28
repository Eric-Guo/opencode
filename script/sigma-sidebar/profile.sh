#!/usr/bin/env bash
# From packages/desktop on macOS. Keep the probe and its Cargo example outside the desktop tree.
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
[[ $PWD == "$root/packages/desktop" && $(uname) == Darwin ]]
scratch=$(mktemp -d "${TMPDIR:-/tmp}/sidebar-profile.XXXXXXXX")
echo "Private offline run in $scratch"
export TMPDIR="$scratch" CARGO_NET_OFFLINE=true CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$scratch/target}"
export PATH="$(dirname "$(rustup which cargo)"):$PATH"
[[ $(df -k "$scratch" | awk 'END { print $4 }') -gt 44040192 ]]
(
  cd "$root"
  # Give this source copy fresh timestamps when comparing two revisions in a private target.
  git ls-files -z packages/desktop packages/7777-rs | rsync -rlp --from0 --files-from=- . "$scratch/"
)
cd "$scratch/packages/desktop"
mkdir -p apps/desktop/examples
# Offline layout tests only. Supply the storage mode in the scratch copy,
# without installing a transport, credential, or service.
cat >> apps/desktop/src/workspace/lifecycle/launch/supervised.rs <<'RS'

pub(crate) fn profile_probe() {
    ORIGIN.set(crate::arg("--server").unwrap()).unwrap();
}
RS
cp "$root/script/sigma-sidebar/profile.rs" apps/desktop/src/profile_probe.rs
printf '\npub mod profile_probe;\n' >> apps/desktop/src/lib.rs
echo 'fn main() { opencode_desktop::profile_probe::run(); }' > apps/desktop/examples/profile_probe.rs

build_probe() {
  cargo build --locked --offline -j1 --config 'profile.dev.package."*".opt-level=0' \
    -p opencode-desktop --example profile_probe "$@"
}
build_probe
export ORDINARY="$scratch/ordinary" PROBE="$scratch/combined" FRAME="$scratch/wide.png"
cp "$CARGO_TARGET_DIR/debug/examples/profile_probe" "$ORDINARY"
build_probe --features sigma-charts,sigma-sidebar
cp "$CARGO_TARGET_DIR/debug/examples/profile_probe" "$PROBE"
cd "$root/script/sigma-sidebar"
bun test ./profile.js --timeout=30000

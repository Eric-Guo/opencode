#!/bin/bash
# One version and the same packaging checks on Apple Silicon and GitLab's Linux x64 host.
set -euo pipefail
cd "$(dirname "$0")/.."
source script/sigma-zig.sh

case "${1:-}" in
  windows-x64|darwin-arm64) targets=("$1") ;;
  both) targets=(windows-x64 darwin-arm64) ;;
  --version) ;;
  *) echo "Usage: bash script/build-sigma-desktop.sh windows-x64|darwin-arm64|both|--version" >&2; exit 1 ;;
esac

unset OPENCODE_DESKTOP_APP OPENCODE_CLI_DIST OPENCODE_DESKTOP_CLI OPENCODE_DESKTOP_NATIVE_CLI
unset OPENCODE_PTY_BIN OPENCODE_VERSION OPENCODE_WEB_DIR RUST_TARGET CARGO_BUILD_TARGET CARGO_TARGET_DIR RUSTC
unset OPENCODE_RUNE_BUNDLE_ASSETS OPENCODE_RUNE_BUNDLE_I18N OPENCODE_RUNE_TRACK_GIT_HEAD
export OPENCODE_CHANNEL=dev OPENCODE_DESKTOP_EXTENSION=../desktop-tab
OPENCODE_VERSION=$(bun -e 'import { Script } from "./packages/script/src/index.ts"; console.log(Script.version)' | tail -1)
export OPENCODE_VERSION
release=$(node -p "require('./packages/desktop-electron/package.json').version")
[[ $release =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $OPENCODE_VERSION =~ ^0\.0\.0-dev-[0-9]+(\.[0-9]+)?$ ]] || {
  echo "Invalid SigmaAgents product version or dev build ID" >&2
  exit 1
}
if [[ $1 == --version ]]; then
  echo "$release $OPENCODE_VERSION"
  exit 0
fi

copy=(ditto)
if [[ $(uname -s) == Linux && $(uname -m) == x86_64 && $1 == windows-x64 ]]; then
  # GitLab uses detached checkouts. The Windows packer selects the native CLI by branch.
  [[ ${OPENCODE_BUILD_BRANCH:-} == eric_dev && $(git rev-parse HEAD) == "${CI_COMMIT_SHA:?}" ]] || exit 1
  copy=(cp -a)
else
  [[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || { echo "Use a native Apple Silicon shell" >&2; exit 1; }
  [[ $(git branch --show-current) == eric_dev ]] || { echo "Expected eric_dev" >&2; exit 1; }
fi
: "${SIGMA_AES_128_ECB_KEY:?Load the SigmaAgents build environment first}"
echo "Building SigmaAgents $release ($OPENCODE_VERSION)"
# Capture independent worktrees before compilation and check again before packing.
inputs() (
  unset SIGMA_AES_128_ECB_KEY
  cd packages/plm-meeting
  bun --no-env-file --preload ./src/test/preload.ts ../../script/sigma-inputs.mjs "${targets[@]}"
)
mkdir -p dist/desktop
manifest="$PWD/dist/desktop/SigmaAgents-inputs-$OPENCODE_VERSION.json"
inputs > "$manifest"
(cd packages/plm-meeting && bun run build)

# A subshell keeps the cross-compiler settings out of the native build.
build_target() (
  local target=$1 work app resources bin
  shift
  export OPENCODE_TARGET="$target"
  work=$(mktemp -d "${TMPDIR:-/tmp}/sigma-$target.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  sigma_zig "$target" "$work"
  cd packages/desktop-electron
  bun run build "$@"
  (cd ../.. && inputs) | cmp - "$manifest"
  if [[ $target == windows-x64 ]]; then
    bun run build:windows-cli "$@"
    bun run pack

    # Compile the standalone terminal without the SigmaAgents build credentials.
    # CI's Git wrapper in PATH needs the real Git path even for Ghostty's local merge-file.
    env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}" \
      ${SIGMA_GIT:+"SIGMA_GIT=$SIGMA_GIT"} \
      ZIG="$ZIG" ZIG_LIBC="$ZIG_LIBC" ZIG_GLOBAL_CACHE_DIR="$GHOSTTY_VT_CACHE_DIR/zig-pkg-cache" \
      bun --no-env-file --no-install ../../script/ghostty-windows/build.ts "$work/terminal"
    "${copy[@]}" "$work/terminal/package" ../../dist/desktop/app/resources/ghostty

    # Keep NSIS input outside the packer's output directory and check this build's EXEs.
    app="$work/app"
    "${copy[@]}" ../../dist/desktop/app "$app"
    cmp dist/win-unpacked/SigmaAgents.exe "$app/SigmaAgents.exe"
    cmp resources/opencode-cli.exe "$app/resources/sigmaagents-v$release-x64.exe"
    cmp out/main/windows-cli/dev/opencode-native.exe "$app/resources/opencode-native.exe"
    cmp dist/win-unpacked/resources/app.asar "$app/resources/app.asar"
    test -f "$app/SigmaAgents Lite.cmd"
    diff -qr "$work/terminal/package" "$app/resources/ghostty"
    node ../../script/stage-sigma-lite.mjs --verify "$app/resources/sigma-lite" "$OPENCODE_VERSION"
    if [[ $(uname -s) == Linux ]]; then
      # NSIS creates its uninstaller with a 32-bit bootstrapper, even on x64.
      OPENCODE_DESKTOP_APP="$app" WINEARCH=win32 WINEPREFIX="$work/wine" DEBUG=electron-builder \
        xvfb-run -a bash -ec 'bun run pack; wineserver -w'
    else
      OPENCODE_DESKTOP_APP="$app" bun run pack
    fi
    shasum -a 256 "../../dist/desktop/SigmaAgents-win-x64-$OPENCODE_VERSION.exe"
    if [[ $(uname -s) == Linux ]]; then bun ../../.gitlab/sigma-artifacts.ts; fi
  else
    bun run pack --app-only
    app="$PWD/dist/mac-arm64/SigmaAgents.app"
    resources="$app/Contents/Resources"
    test -x "$resources/SigmaAgents Lite.command"
    node ../../script/stage-sigma-lite.mjs --verify "$resources/sigma-lite" "$OPENCODE_VERSION"
    for bin in "$app/Contents/MacOS/SigmaAgents" "$resources/sigma-lite/SigmaAgents Lite" \
      "$resources/sigmaagents-v$release-arm64"; do
      lipo "$bin" -verify_arch arm64
    done
    codesign --verify --deep --strict "$app"
    echo "Verified $app"
  fi
)

for target in "${targets[@]}"; do
  if [[ $(uname -s) == Linux ]]; then
    build_target "$target" --skip-install
  else
    build_target "$target"
  fi
done

#!/bin/bash
# Source from Bash with set -e. The caller owns the temporary directory.
sigma_zig() {
  local target=$1 work=$2 prefix version
  if [[ $(uname -s) == Darwin ]]; then
    prefix=$(brew --prefix zig)
    export PATH="$prefix/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
  fi
  ZIG=$(command -v zig)
  export ZIG
  version=$("$ZIG" version)
  if [[ $version != 0.17.1 ]]; then
    echo "Expected Zig 0.17.1, found $version at $ZIG" >&2
    return 1
  fi
  echo "Using Zig $version for $target ($ZIG)"
  # Rune's default Ghostty cache key omits the compiler version.
  unset GHOSTTY_VT_LIB GHOSTTY_SOURCE_DIR GHOSTTY_ZIG_SYSTEM_DIR ZIG_LIBC
  export GHOSTTY_VT_CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/seer/ghostty-vt/${prefix:+homebrew-}$version"
  case "$target" in
    darwin-arm64) return 0 ;;
    windows-x64) sigma_windows_sdk "$work" ;;
    *) echo "Unsupported target: $target" >&2; return 1 ;;
  esac
}

sigma_windows_sdk() {
  local work=$1 sdk llvm mac_sdk cc_dir pin url sha archive key cache
  sdk="${XWIN_CACHE_DIR:-$HOME/Library/Caches/cargo-xwin}/xwin"
  if [[ ! -d "$sdk/sdk/lib/ucrt/x86_64" || ! -d "$sdk/crt/lib/x86_64" ]]; then
    echo "Missing Windows SDK or CRT. Run cargo xwin cache xwin from packages/desktop." >&2
    return 1
  fi
  mkdir -p "$GHOSTTY_VT_CACHE_DIR"
  mac_sdk=
  cc_dir=
  if [[ $(uname -s) == Darwin ]]; then
    llvm=$(brew --prefix llvm)
    export PATH="$llvm/bin:$PATH"
    mac_sdk=$(xcrun --sdk macosx --show-sdk-path)
  fi
  if [[ $(uname -s) == Linux ]]; then
    # The Linux build runner also reads the target libc file and requires a GCC directory.
    cc_dir=$(dirname "$(cc -print-libgcc-file-name)")
    test -f "$cc_dir/libgcc.a"
  fi
  pin="$(dirname "${BASH_SOURCE[0]}")/../packages/desktop/crates/terminal/build_support.rs"
  url=$(sed -n '/^pub const GHOSTTY_TARBALL_URL:/{n;s/.*"\(.*\)";/\1/p;}' "$pin")
  sha=$(sed -n '/^pub const GHOSTTY_TARBALL_SHA256:/{n;s/.*"\(.*\)";/\1/p;}' "$pin")
  if [[ -z $url || ! $sha =~ ^[0-9a-f]{64}$ ]]; then
    echo "Cannot read the Ghostty pin from $pin" >&2
    return 1
  fi
  archive="$GHOSTTY_VT_CACHE_DIR/$sha.tar.gz"
  if [[ -f "$archive" ]]; then
    printf '%s  %s\n' "$sha" "$archive" | shasum -a 256 -c -
  else
    curl -fsSL "$url" -o "$work/ghostty.tar.gz"
    printf '%s  %s\n' "$sha" "$work/ghostty.tar.gz" | shasum -a 256 -c -
    mv "$work/ghostty.tar.gz" "$archive"
  fi
  # Cargo tracks GHOSTTY_SOURCE_DIR. Keep it stable across temporary packaging
  # directories, and invalidate it when the pin, SDK paths or Wuffs patch change.
  key=$({ printf '%s\n' "$sha" "$sdk" "$mac_sdk" "$cc_dir"; cat "${BASH_SOURCE[0]}"; } | shasum -a 256 | cut -d' ' -f1)
  cache="$GHOSTTY_VT_CACHE_DIR/windows-$key"
  export GHOSTTY_SOURCE_DIR="$cache/ghostty"
  export ZIG_LIBC="$cache/windows-libc.txt"
  if [[ -f "$cache/ready" ]]; then return 0; fi
  mkdir -p "$cache/libs" "$GHOSTTY_SOURCE_DIR"
  ln -sf "$sdk/sdk/lib/ucrt/x86_64/"*.lib "$cache/libs/"
  # Zig also links host tools while cross-compiling.
  if [[ -n "$mac_sdk" ]]; then ln -sf "$mac_sdk/usr/lib/"libSystem*.tbd "$cache/libs/"; fi
  cat > "$ZIG_LIBC" <<EOF
include_dir=$sdk/sdk/include/ucrt
sys_include_dir=$sdk/crt/include
cc_dir=$cc_dir
crt_dir=$cache/libs
msvc_lib_dir=$sdk/crt/lib/x86_64
kernel32_lib_dir=$sdk/sdk/lib/um/x86_64
darwin_sdk_dir=$mac_sdk
EOF


  tar -xzf "$archive" --strip-components 1 -C "$GHOSTTY_SOURCE_DIR"

  if [[ $(uname -s) == Linux ]]; then
    env -i HOME="$HOME" PATH="$PATH" ZIG="$ZIG" GHOSTTY_SOURCE_DIR="$GHOSTTY_SOURCE_DIR" \
      ZIG_GLOBAL_CACHE_DIR="$GHOSTTY_VT_CACHE_DIR/zig-pkg-cache" node .gitlab/ghostty-packages.mjs
  fi

  # Pass the SDK to Wuffs' C translator in this cached source tree only.
  node - "$GHOSTTY_SOURCE_DIR/pkg/wuffs/build.zig" <<'JS'
const fs = require("node:fs")
const file = process.argv[2]
const source = fs.readFileSync(file, "utf8")
const anchor = "            .link_libc = windows,"
if (source.split(anchor).length !== 2) throw new Error("Check the Wuffs build in the pinned Ghostty source")
const libc = JSON.stringify(process.env.ZIG_LIBC)
fs.writeFileSync(file, source.replace(anchor, () => anchor + "\n            .libc_file = .{ .direct = .{ .cwd_relative = " + libc + " } },"))
JS
  touch "$cache/ready"
}

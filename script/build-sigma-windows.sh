#!/bin/bash
# Use the same xwin SDK and CRT cache as the Windows Rune cross-build.
set -euo pipefail
: "${1:?Pass a new output path for sigma-windows.exe}"
test ! -e "$1"
xwin="${XWIN_CACHE_DIR:-$HOME/Library/Caches/cargo-xwin}"
# cargo-xwin only adds its cached linker when lld-link is absent from PATH.
linker="$xwin/lld-link"
if [[ ! -x $linker ]]; then linker=lld-link; fi
object=$(mktemp)
trap 'rm -f "$object"' EXIT
"${CLANG_CL:-clang-cl}" --target=x86_64-pc-windows-msvc /W4 /WX /O2 /MT /c \
  -imsvc "$xwin/xwin/crt/include" -imsvc "$xwin/xwin/sdk/include/ucrt" \
  -imsvc "$xwin/xwin/sdk/include/shared" -imsvc "$xwin/xwin/sdk/include/um" \
  /Fo"$object" -- "$(dirname "$0")/sigma-windows.c"
"$linker" /out:"$1" /libpath:"$xwin/xwin/crt/lib/x86_64" \
  /libpath:"$xwin/xwin/sdk/lib/um/x86_64" /libpath:"$xwin/xwin/sdk/lib/ucrt/x86_64" \
  /nodefaultlib:libucrt.lib /defaultlib:ucrt.lib "$object" kernel32.lib advapi32.lib iphlpapi.lib ws2_32.lib \
  user32.lib userenv.lib

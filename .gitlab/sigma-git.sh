#!/bin/bash
set -eu

# Cargo passes Git options before fetch. Change only the URL, preserving the locked refspec.
fetch=false
for arg in "$@"; do
  case "$arg" in
    fetch) fetch=true ;;
    https://github.com/anomalyco/rune|https://github.com/anomalyco/psychoscript)
      [[ $fetch == true ]] || break
      mirror="https://git.thape.com.cn/ai/${arg##*/}.git"
      if "$SIGMA_GIT" "${@/#$arg/$mirror}"; then exit 0; fi
      echo "Fetch from $mirror failed, retrying $arg" >&2
      break ;;
  esac
done
exec "$SIGMA_GIT" "$@"

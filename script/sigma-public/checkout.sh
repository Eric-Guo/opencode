#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export GIT_TERMINAL_PROMPT=0
public_git() { git -c submodule.recurse=false -c fetch.recurseSubmodules=false -c credential.helper= "$@"; }
fail() { echo "$*" >&2; exit 1; }

verify() {
  local dir=$1 pin=$2
  [[ $(public_git -C "$dir" rev-parse --show-toplevel) == "$PWD/$dir" ]] || fail "Wrong checkout at $dir"
  [[ $(public_git -C "$dir" rev-parse HEAD) == "$pin" ]] || fail "Expected $dir at $pin. Preserve your work and move it manually or use a fresh clone."
  echo "$dir $pin"
}

for name in 7777 desktop-bridge desktop-electron desktop-tab nexus-runtime thape-web; do
  dir=packages/$name
  url=https://github.com/Eric-Guo/opencode-${name/7777/agent-7777}.git
  pin=$(public_git rev-parse "HEAD:$dir")
  [[ $(public_git ls-files -s -- "$dir") == "160000 $pin 0"* ]] || fail "Staged or missing gitlink at $dir"
  if [[ -e $dir/.git && $(public_git -C "$dir" remote get-url origin) != "$url" ]]; then
    fail "Unexpected $dir origin. Use a dedicated public clone."
  fi
  public_git config --local "submodule.$dir.url" "$url"
  if [[ ! -e $dir/.git ]]; then
    cache=$(public_git rev-parse --git-path "modules/$dir")
    if [[ -d $cache ]]; then
      fail "Found detached submodule storage at $cache. Restore the checkout or use a fresh clone."
    fi
    public_git submodule update --init --checkout -- "$dir"
  fi
  verify "$dir" "$pin"
done

primary=packages/7777
common=$(public_git -C "$primary" rev-parse --path-format=absolute --git-common-dir)
while read -r name branch pin; do
  dir=packages/$name
  if [[ ! -e $dir ]]; then
    if ! public_git -C "$primary" cat-file -e "$pin^{commit}" 2>/dev/null; then
      public_git -C "$primary" fetch origin "$branch"
    fi
    public_git -C "$primary" worktree add --detach "../$name" "$pin"
  fi
  verify "$dir" "$pin"
  [[ $(public_git -C "$dir" rev-parse --path-format=absolute --git-common-dir) == "$common" ]] || fail "Unrelated worktree $dir"
done <script/sigma-public/worktrees.txt
public_git -C "$primary" worktree list

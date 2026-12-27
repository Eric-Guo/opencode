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
while read -r name branch extra; do
  [[ $name =~ ^[a-zA-Z0-9_-]+$ && -z $extra ]] && public_git check-ref-format "refs/heads/$branch" ||
    fail "Expected a worktree name and branch in worktrees.txt: $name $branch $extra"
  dir=packages/$name
  remote=refs/remotes/origin/$branch
  public_git -C "$primary" fetch --no-tags origin "+refs/heads/$branch:$remote"
  tip=$(public_git -C "$primary" rev-parse --verify "$remote^{commit}")
  # Private to this linked worktree. Ordinary fetches can replace origin's history.
  synced=refs/worktree/sigma-public/$branch
  if [[ ! -e $dir ]]; then
    public_git -C "$primary" worktree add --detach "../$name" "$tip"
  else
    [[ $(public_git -C "$dir" rev-parse --show-toplevel) == "$PWD/$dir" &&
       $(public_git -C "$dir" rev-parse --path-format=absolute --git-common-dir) == "$common" ]] ||
      fail "Unrelated checkout at $dir. Preserve it and use a fresh clone."
    if public_git -C "$dir" symbolic-ref -q HEAD >/dev/null; then
      fail "$dir is on a local branch. Save your work, then run git -C $dir switch --detach --no-overwrite-ignore origin/$branch and retry."
    fi
    head=$(public_git -C "$dir" rev-parse HEAD)
    if [[ $head != "$tip" ]]; then
      changes=$(public_git -C "$dir" status --porcelain --untracked-files=normal --ignore-submodules=none)
      [[ -z $changes ]] || fail "Cannot update $dir to origin/$branch. Review git -C $dir status, save edits and untracked files on a topic branch or stash with -u, then retry."
      # Also allow older pinned checkouts whose commits are still published.
      previous=$(public_git -C "$dir" rev-parse -q --verify "$synced" || true)
      if [[ $head != "$previous" ]] &&
         ! public_git -C "$dir" merge-base --is-ancestor "$head" "$tip"; then
        fail "Possible local commits in $dir. Save HEAD with git -C $dir branch renderer-backup (use a unique name), review git -C $dir log origin/$branch..HEAD, then git -C $dir switch --detach --no-overwrite-ignore origin/$branch and retry."
      fi
      public_git -C "$dir" switch --detach --no-overwrite-ignore "$tip"
    fi
  fi
  verify "$dir" "$tip"
  public_git -C "$dir" update-ref "$synced" "$tip"
done <script/sigma-public/worktrees.txt
public_git -C "$primary" worktree list

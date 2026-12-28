#!/bin/bash
# Local review only. Require an isolated worktree and never reuse a dist directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
source script/sigma-package.sh
sigma_prepare "$@"

base=b7deb40fbb404bc8e263c626150010b8a553f7b5
companion=8b8c54acb2c69da2fd6490dca6ca16920834b3b6
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || { echo "Use Apple Silicon" >&2; exit 1; }
[[ -f .git && $(stat -f %Lp .) == 700 && $(git branch --show-current) =~ ^rune-phase3ab1(-[0-9]+)?$ ]] ||
  { echo "Expected a private rune-phase3ab1 worktree (mode 700)" >&2; exit 1; }
[[ -z ${OPENCODE_BUILD_BRANCH:-} && -z ${CI:-} && -z ${GITHUB_ACTIONS:-} ]] ||
  { echo "Use a local checkout without a build branch override" >&2; exit 1; }
git merge-base --is-ancestor "$base" HEAD
git diff --quiet "$base" HEAD -- packages resources
[[ $(git rev-parse HEAD:packages/desktop-electron) == f1ef1560795109a1267a1203af8613def835584c &&
   $(git -C packages/desktop-electron rev-parse HEAD) == "$companion" ]] ||
  { echo "Missing paired Lite packaging companion $companion" >&2; exit 1; }
for dir in dist/desktop packages/desktop-electron/{dist,out} packages/cli/dist-node packages/plm-meeting/dist; do
  [[ ! -e $dir && ! -L $dir ]] || { echo "Preserve the existing $dir before building" >&2; exit 1; }
done
copy=(ditto)
mkdir -p artifacts
candidate=$(mktemp -d "$PWD/artifacts/$OPENCODE_VERSION-$variant.XXXXXX")
echo "Private output $candidate"
sigma_package
mv dist/desktop "$candidate/desktop"
mv packages/desktop-electron/dist "$candidate/electron"
mv packages/desktop-electron/out "$candidate/out"
mv packages/cli/dist-node "$candidate/dist-node"
mv packages/plm-meeting/dist "$candidate/meeting"
echo "Verified private candidate $candidate"

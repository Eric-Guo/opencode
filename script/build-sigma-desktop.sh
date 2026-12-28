#!/bin/bash
# One version and the same packaging checks on Apple Silicon and GitLab's Linux x64 host.
set -euo pipefail
cd "$(dirname "$0")/.."
source script/sigma-package.sh
sigma_prepare "$@"

copy=(ditto)
if [[ $(uname -s) == Linux && $(uname -m) == x86_64 && $1 == windows-x64 ]]; then
  # GitLab uses detached checkouts. The Windows packer selects the native CLI by branch.
  [[ ${OPENCODE_BUILD_BRANCH:-} == eric_dev && $(git rev-parse HEAD) == "${CI_COMMIT_SHA:?}" ]] || exit 1
  copy=(cp -a)
else
  [[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || { echo "Use a native Apple Silicon shell" >&2; exit 1; }
  [[ $(git branch --show-current) == eric_dev ]] || { echo "Expected eric_dev" >&2; exit 1; }
fi
sigma_package

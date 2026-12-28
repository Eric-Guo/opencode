#!/bin/bash
# Run only disposable build steps. Never execute the GitLab checkout or release hooks on the Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ ${1:-} == "" || $1 == --probe ]] || { echo "Usage: bun run disk rehearsal [--probe]" >&2; exit 1; }
version=$(sed -n 's/^  PLAYWRIGHT_VERSION: "\(.*\)"/\1/p' .gitlab-ci.yml)
image="mcr.microsoft.com/playwright:v$version-noble"
scratch=$(mktemp -d)
name="sigma-rehearsal-$$"
engine=(docker --context orbstack)
existing=$("${engine[@]}" image ls --quiet --filter "reference=$image")
cleanup() {
  rm -rf "$scratch"
  "${engine[@]}" container rm -fv "$name" >/dev/null 2>&1 || true
  if [[ -z $existing ]] && "${engine[@]}" image inspect "$image" >/dev/null 2>&1; then
    "${engine[@]}" image rm "$image" >/dev/null || echo "Image is still in use: $image" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
"${engine[@]}" run --platform linux/amd64 --name "$name" --detach "$image" sleep infinity
inside() { "${engine[@]}" exec -i "$name" "$@"; }
inside bash -eu <<'LINUX'
test "$(dpkg --print-architecture)" = amd64
test "$(uname -m)" = x86_64
df -h /
test "$(df -Pk / | awk 'NR==2 { print $4 }')" -gt 31457280
dpkg --add-architecture i386
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends wine:amd64 wine32:i386 wine64:amd64 wine32-preloader:i386 wine64-preloader:amd64 xvfb xauth nsis
# Wine's own cmd.exe can run even when the 32-bit NSIS executable cannot load.
probe=$(mktemp -d)
cd "$probe"
makensis -V2 - <<'NSIS'
Unicode true
Name "SigmaAgents packaging probe"
OutFile "bootstrap.exe"
RequestExecutionLevel user
SilentInstall silent
Section
  WriteUninstaller "$EXEDIR\uninstaller.exe"
SectionEnd
Section "Uninstall"
SectionEnd
NSIS
WINEDEBUG=-all WINEARCH=win32 WINEPREFIX="$probe/wine" timeout 90 xvfb-run -a bash -ec 'wine "$PWD/bootstrap.exe"; wineserver -w'
test -s uninstaller.exe
echo "Generated NSIS uninstaller in Wine"
cd /
rm -rf "$probe"
LINUX
if [[ ${1:-} == --probe ]]; then exit 0; fi
: "${SIGMA_AES_128_ECB_KEY:?Load the SigmaAgents build environment first}"

# A shallow fetch copies the selected Git trees without caches, local profiles or host remotes.
snapshot() {
  local dir=$1 rev=$2
  git init -q "$scratch/$dir"
  git -C "$scratch/$dir" fetch -q --no-tags --depth=1 "file://$PWD/$dir" "$rev"
  git -C "$scratch/$dir" checkout -q --detach FETCH_HEAD
}
snapshot . "$(git rev-parse HEAD)"
while read -r mode kind rev dir; do
  if [[ $mode == 160000 && $kind == commit ]]; then snapshot "$dir" "$rev"; fi
done < <(git ls-tree -r HEAD)
nexus_branch=$(sed -n 's/^  NEXUS_UI_BRANCH: "\(.*\)"/\1/p' .gitlab-ci.yml)
meeting_branch=$(sed -n 's/^  PLM_MEETING_BRANCH: "\(.*\)"/\1/p' .gitlab-ci.yml)
nexus=$(git -C packages/7777 rev-parse --verify "refs/heads/$nexus_branch")
meeting=$(git -C packages/7777 rev-parse --verify "refs/heads/$meeting_branch")
snapshot packages/nexus-ui "$nexus"
snapshot packages/plm-meeting "$meeting"

# Include pending packaging changes in the temporary checkout only.
for file in .gitlab-ci.yml .gitlab/install-bun.sh .gitlab/sigma-{linux,git}.sh .gitlab/sigma-artifacts.ts .gitlab/ghostty-packages.mjs script/build-sigma-{desktop,windows}.sh script/sigma-zig.sh script/ghostty-windows/build.ts; do
  cp "$file" "$scratch/$file"
  git -C "$scratch" add -- "$file"
done
if ! git -C "$scratch" diff --cached --quiet; then
  git -C "$scratch" -c user.name=Rehearsal -c user.email=local@example.invalid -c commit.gpgsign=false commit -qm "test(ci): rehearse Windows packaging"
fi

"${engine[@]}" cp "$scratch/." "$name:/build"
toolchain=$(sed -n 's/^channel = "\(.*\)"/\1/p' "$scratch/packages/cli-rs/rust-toolchain.toml")
"${engine[@]}" exec -i -w /build -e RUSTUP_TOOLCHAIN="$toolchain" "$name" bash -eu <<'LINUX'
git config --global --add safe.directory /build
df -h /
test "$(df -Pk / | awk 'NR==2 { print $4 }')" -gt 31457280
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends build-essential python3-setuptools ripgrep unzip clang lld llvm pkg-config libssl-dev xz-utils patch libdigest-sha-perl rustup
bash .gitlab/install-bun.sh
export BUN_INSTALL_CACHE_DIR=/build/.cache/bun HUSKY=0 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
bun .gitlab/cache-ghostty.ts
bun install --frozen-lockfile --os=linux --os=win32 --cpu=x64
bash script/build-sigma-desktop.sh --version
rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update --component rustfmt
LINUX

# Pass the build key through the exec environment only, never through a Dockerfile or CLI value.
zig_host=x86_64
if [[ $(uname -m) == arm64 ]]; then zig_host=aarch64; fi
"${engine[@]}" exec -w /build -e SIGMA_AES_128_ECB_KEY -e OPENCODE_CHANNEL=dev -e OPENCODE_TARGET=windows-x64 \
  -e SIGMA_ZIG_HOST="$zig_host" \
  -e RUSTUP_TOOLCHAIN="$toolchain" \
  -e CI_COMMIT_SHA="$(git -C "$scratch" rev-parse HEAD)" -e NEXUS_UI_REV="$nexus" -e PLM_MEETING_REV="$meeting" \
  "$name" bash -ec 'export PATH="$HOME/.cargo/bin:$PATH"; bash .gitlab/sigma-linux.sh'

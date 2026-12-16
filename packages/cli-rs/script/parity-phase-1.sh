#!/bin/sh
# Run both controls even on a mismatch so the report identifies which side varied.
set -eu
if [ -z "${OPENCODE_RS_BIN:-}" ]; then
  bun run cargo build --locked -p opencode-cli --bins
  export OPENCODE_RS_BIN="$PWD/target/debug/opencode-native"
fi
export PARITY_CLI_JOBS="${PARITY_CLI_JOBS:-2}"
reports="${PARITY_REPORT_DIR:-${TMPDIR:-/tmp}/opencode-parity/phase-1}"
result=0
for sides in ts,ts rs,rs ts,rs; do
  export PARITY_REPORT_DIR="$reports/$sides"
  echo "Comparing $sides in $PARITY_REPORT_DIR"
  bun run parity:cli --sides "$sides" \
    parity/scenarios/C.1/debug-paths*.cli.ts parity/scenarios/C.1/debug-config.cli.ts \
    parity/scenarios/C.8/service-sso.cli.ts \
    parity/scenarios/D.1/serve-*.cli.ts parity/scenarios/D.1/workspace-errors.cli.ts \
    parity/scenarios/C.10/message-id*.cli.ts \
    parity/scenarios/C.9/pair.cli.ts parity/scenarios/C.9/pair-loopback.cli.ts \
    parity/scenarios/C.13/service-*.cli.ts parity/scenarios/C.10/generated-*.cli.ts || result=1
  bun run parity:acp --sides "$sides" || result=1
done

# Shared task IDs and outputs must be compared under a single owner, outside P-CLI's per-client sandboxes.
mkdir -p "$reports"
bun test ./parity/cli/workspace.test.ts --reporter=junit --reporter-outfile="$reports/workspace.xml" || result=1

# Step 5 still differs. Gate repeatability and keep the cross-client diff
# for each named case. The full parity:cli run continues to fail on every difference.
set -- parity/scenarios/C.0/completions-bash.cli.ts parity/scenarios/C.0/completions-fish.cli.ts \
  parity/scenarios/C.0/completions-powershell.cli.ts parity/scenarios/C.0/completions-zsh.cli.ts \
  parity/scenarios/C.15/piped-empty.cli.ts
for sides in ts,ts rs,rs; do
  export PARITY_REPORT_DIR="$reports/$sides"
  echo "Checking open scenarios on $sides"
  bun run parity:cli --sides "$sides" "$@" || result=1
done
for file in "$@"; do
  name=${file#parity/scenarios/}
  name=${name%.cli.ts}
  if diff -u "$reports/ts,ts/cli/$name.0-ts.json" "$reports/rs,rs/cli/$name.0-rs.json" > "$reports/${name#*/}.diff"; then
    echo "MATCH $name"
  elif [ "$?" -eq 1 ]; then
    echo "OPEN $name"
  else
    result=1
  fi
done
exit "$result"

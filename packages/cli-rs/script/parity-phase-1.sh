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
    parity/scenarios/C.0/completions-bash.cli.ts parity/scenarios/C.0/completions-fish.cli.ts \
    parity/scenarios/C.0/completions-powershell.cli.ts parity/scenarios/C.0/completions-zsh.cli.ts \
    parity/scenarios/C.15/piped-empty.cli.ts parity/scenarios/C.1/debug-agent.cli.ts \
    parity/scenarios/C.1/debug-agent-*.cli.ts \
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

# Compare native and delegated Nexus actions against isolated registered services.
PARITY_REPORT_DIR="$reports" bun test ./parity/cli/nexus.test.ts --reporter=junit --reporter-outfile="$reports/nexus.xml" || result=1
exit "$result"

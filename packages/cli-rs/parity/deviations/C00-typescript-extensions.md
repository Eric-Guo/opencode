# C00: TypeScript-only CLI extensions

The TypeScript CLI implements Nexus, workspace sharing, single-agent debugging and remote audio controls.
The native CLI has no handlers for these features and does not advertise them.

The command tree, help and usage error fixtures record the full TypeScript CLI. For the native command table,
wizard and output comparisons, `crates/cli/src/tests/mod.rs` lists the exceptions by command path. The output
comparison also removes the extra column padding introduced by the wider `--workspace-sharing` flag.
Remove each exception when the native CLI implements it.

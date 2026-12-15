# C00: TypeScript-only CLI extensions

The native CLI omits Nexus, tasks, single-agent debugging and several `run` and `session list` options,
including workspace sharing. For `serve`, the native CLI accepts `--workspace-sharing` and `--allow-remote-audio`
and forwards the original arguments to the TypeScript CLI, which validates the server configuration.

The command tree, help and usage error fixtures record the full TypeScript CLI. For the native command table,
wizard and output comparisons, `crates/cli/src/tests/mod.rs` lists the exceptions by command path. The output
comparison also removes the extra column padding introduced by the wider `--workspace-sharing` flag.
Remove each exception when the native CLI implements it.

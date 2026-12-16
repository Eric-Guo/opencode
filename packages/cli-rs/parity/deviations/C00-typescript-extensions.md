# C00: TypeScript-only CLI extensions

The remaining missing command paths are `nexus` and `debug agent`. The command tree, help and usage error
fixtures record the full TypeScript CLI. For the native command table, wizard and output comparisons,
`crates/cli/src/tests/mod.rs` lists the exceptions by command path. Remove each exception when the
native CLI implements it.

The comparisons include all workspace flags and the `task` command. Rust forwards shared `run`, shared
`session list`, `task` and `serve` to the matching TypeScript CLI for validation and execution.
Ordinary `run` handles the hidden `--message-id` natively. A shared run reserves that ID for the owner.

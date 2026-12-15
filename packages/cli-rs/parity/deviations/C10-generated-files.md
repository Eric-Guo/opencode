# C10: saving generated files in text mode

Both clients save inline files under the local data directory at `generated/<session>/<basename>`.
Both print a remote URL directly. JSON mode emits the original file part and writes nothing to disk.

TypeScript uses `Buffer.from(payload, "base64")` and writes directly to the named path. Rust accepts
standard base64 with or without padding, reports a missing comma or invalid payload, and rejects
control characters and invalid path components. It replaces the destination with a completed
temporary file (mode `0600` on Unix). A bad payload leaves an earlier result intact, and a symlink
at the destination cannot redirect a write. See the tests in `crates/cli/src/run/files.rs`.

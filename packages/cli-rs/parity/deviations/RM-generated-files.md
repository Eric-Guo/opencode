# RM: generated files at Low verbosity

TypeScript groups generated files with activity at Low verbosity
(`packages/tui/src/routes/session/grouping/session.ts`). The summary counts tools, thoughts and
instructions only. A file-only response has an empty label, so `ActivityGroup` in `group-view.tsx`
does not render the file. At Medium and High each file gets its own row.

Rust shows the same generated-file row at all three levels (`crates/tui/src/routes/session/grouping.rs`).
A generated file can be the entire answer. Lowering the detail of tool activity should keep that answer
visible. The `messages` tests in `crates/tui/tests/all` cover live and stored files at Low verbosity.

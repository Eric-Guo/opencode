# F03 — Follow-up questions in `/btw`

With `side_threads` enabled, the TypeScript TUI opens a persistent thread for
`/btw <question>`. Entering `/btw` alone opens the thread picker. Users can
ask follow-up questions and approve a handoff to the main session.

The Rust TUI still calls `session.generate` for each question and shows the
answer in a dialog. It has the generated side-thread API bindings, but its
`crates/tui/src/plugins/btw.rs` plugin does not create or reopen threads.

The flag defaults on for local and dev servers and off for packaged
`eric_dev` releases. With `experimental.side_threads` set to `false`, both
TUIs use the one-shot flow covered by `parity/scenarios/E.14/btw.app.ts`.

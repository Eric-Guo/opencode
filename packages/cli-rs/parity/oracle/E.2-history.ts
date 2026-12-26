// P-FILE helper for E.2, driven by crates/tui/tests/all/prompt.rs. Run it from
// <ts-root>/packages/tui with OpenTUI's Solid preload, as parity/lib/provider.ts says.
//
//   bun E.2-history.ts <ts-root> <state>    stdin: [op]; the real PromptHistoryProvider on <state>
//
// An op is {move: [direction, input]}, which prints the entry's text or null, or {append: entry}.
// Prints one JSON array of results. The Rust caller checks the persisted file and reloads it.

import { mount } from "../lib/provider"

const [root, state] = process.argv.slice(2)
if (!root || !state) throw new Error("usage: E.2-history.ts <ts-root> <state>")

const ops = await Bun.stdin.json()
const { app, value: history } = await mount<{
  loaded: Promise<void>
  move(direction: 1 | -1, input: string): { text: string } | undefined
  append(item: unknown): Promise<void>
}>(root, "./prompt/history", "PromptHistoryProvider", "usePromptHistory", {
  cwd: state,
  home: state,
  state,
  worktree: state,
})
const output: unknown[] = []
// Leaving the renderer alive on a thrown error lets Bun exit 0 instead of reporting failure.
try {
  // A clean file needs no startup rewrite. The provider also waits for any repairs.
  await history.loaded
  for (const op of ops) {
    if (op.move) output.push(history.move(op.move[0], op.move[1])?.text ?? null)
    if (op.append) await history.append(op.append)
  }
} finally {
  app.renderer.destroy()
}
console.log(JSON.stringify(output))

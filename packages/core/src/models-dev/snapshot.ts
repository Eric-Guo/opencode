import text from "./snapshot.txt" with { type: "text" }
import type { CompiledSnapshot } from "../models-dev.js"

// The Node executable replaces this loader with a read from its packaged assets.
export function load(): string | CompiledSnapshot {
  return text
}

#!/usr/bin/env bun
// The TS CLI starts its own entrypoint again. Rust starts OPENCODE_TS_BIN. Only the
// server and version probes are scripted, so both clients still run real discovery.
import path from "node:path"

if (process.argv[2] === "--version") {
  console.log("opencode v2.0.0")
  process.exit(0)
}
if (process.argv[2] === "serve") {
  console.error(process.argv[3] === "--service" ? "serve failed" : "unexpected serve arguments")
  process.exit(1)
}

await import(path.resolve(import.meta.dir, "../../../../cli/src/index.ts"))

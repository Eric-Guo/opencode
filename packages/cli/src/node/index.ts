import "./plugin-runtime.promise"
import "./plugin-runtime.effect"

function handlePipeError(error: NodeJS.ErrnoException) {
  if (error.code === "EPIPE") return
  throw error
}

process.stdout.on("error", handlePipeError)
// Detached services outlive the launcher that reads their startup diagnostics.
if (process.argv[2] === "serve" && process.argv.includes("--service")) process.stderr.on("error", handlePipeError)

await import("../index")

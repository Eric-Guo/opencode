import pkg from "../../package.json" with { type: "json" }

// The product release is shared by both About panels and the service filename.
// Service compatibility and updates still use the timestamped dev build.
export const sigmaVersion = pkg.version

export function sigmaService(windows) {
  return `sigmaagents-v${sigmaVersion}-${windows ? "x64.exe" : "arm64"}`
}

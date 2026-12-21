import { join, win32 } from "node:path"
import type { Channel } from "./identity"
import { cliChannel } from "./service/cli-version"

export function cliInvocation(
  binary: string,
  native?: { path: string; channel: Channel },
  platform: NodeJS.Platform = process.platform,
) {
  if (!native) return { command: [binary] }

  // Keep the channel and delegate local to CLI invocations, including those from GUI plugins.
  const env = { OPENCODE_CHANNEL: cliChannel(native.channel), OPENCODE_TS_BIN: binary }

  if (platform === "win32") return { command: [native.path], env }

  return { command: ["/usr/bin/env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), native.path] }
}

export function cliInstallPath(userDataPath: string, version: string, platform: NodeJS.Platform = process.platform) {
  const name = `opencode2-v${version.replace(/[^a-zA-Z0-9._-]/g, "-")}`

  if (platform === "win32") return win32.join(userDataPath, "cli", `${name}.exe`)

  return join(userDataPath, "cli", name)
}

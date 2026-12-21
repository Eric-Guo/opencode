import path from "node:path"
import type { Channel } from "../identity"

export function cliChannel(channel: Channel) {
  return channel === "prod" ? "latest" : channel
}

export function parseCliVersion(output: string) {
  const marker = output.lastIndexOf(" v")
  const version = marker === -1 ? output : output.slice(marker + 2)

  if (!version) throw new Error("V2 CLI did not provide a version")

  return version
}

export function serviceVersion(input: {
  readonly channel: "local" | "dev" | "beta" | "prod"
  readonly isolated?: boolean
  readonly mode: "initial" | "reconnect"
  readonly version: string
}) {
  if (input.mode === "reconnect") return undefined

  if (input.channel === "beta" && !input.isolated) return undefined

  return input.version
}

/**
 * The registration file the CLI writes, or undefined for the shared `service.json` of the released channels. Follows
 * the CLI itself rather than the app's channel, because a source build can run any CLI: a preview build writes
 * `service-<channel>.json` (with dev mapped to this fork's eric_dev identity), a released one `service.json`. Matches
 * the CLI's `ServiceConfig.filename`. An explicit channel takes precedence because CI can give a dev CLI a release version.
 */
export function serviceFile(input: {
  /** The CLI's version. */
  readonly version: string
  /** Explicit CLI channel, including `local` for a CLI built from this checkout. */
  readonly server?: string
  readonly stateHome: string
}) {
  if (input.server === "local" || input.version === "local")
    return path.join(input.stateHome, "opencode", "service-local.json")

  const channel = input.server ?? previewChannel(input.version)

  if (channel === undefined || channel === "latest" || channel === "beta" || channel === "next") return undefined

  const name = channel === "dev" ? "eric_dev" : channel

  return path.join(input.stateHome, "opencode", `service-${name.replace(/[^a-zA-Z0-9._-]/g, "-")}.json`)
}

/** The channel embedded in a preview version such as `0.0.0-dev-202610260744`. */
function previewChannel(version: string) {
  return /^0\.0\.0-(.+?)-\d+(?:\.\d+)?$/.exec(version)?.[1]
}

// Retrying on timeout can also replace a server stuck in a migration longer than 120 s, which is accepted.
export function shouldRetryEnsure(version: string | undefined, message: string) {
  if (version !== undefined) return false

  return (
    message === "Background service failed to start" ||
    message === "Timed out waiting for the background service to start"
  )
}

export function stageName(version: string, arch = process.arch, channel?: Channel) {
  // A release and dev package can share the app version but need different servers.
  const name = channel === "beta" || channel === "prod" ? `${version}-${arch}-${channel}` : `${version}-${arch}`

  return name.replace(/[^a-zA-Z0-9._-]/g, "-")
}

export function keptStages(bundledVersion: string, runningVersion?: string, arch = process.arch) {
  const stages = [stageName(bundledVersion, arch)]

  if (runningVersion && runningVersion !== bundledVersion) stages.push(stageName(runningVersion, arch))

  return stages
}

import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import path from "node:path"
import { Writable } from "node:stream"
import {
  checkInterruptedOwner,
  closeLegacy,
  credential,
  desktopOwner,
  enrollment,
  profile,
  replaceEnrollment,
  serviceConfig,
} from "@opencode/thape/managed"
import { DesktopAuthError, desktopEmployee } from "@opencode/thape/sso"
import { Option, Predicate, Schema } from "effect"
import { signInLog } from "./sign-in-log"

type Request = Parameters<typeof desktopEmployee>[1]

export function legacyBearer(desktop: string) {
  return path.join(desktop, ".thape-sso-bearer-api-key")
}

// The timestamped dev CLI and desktop database identify the old installation
// layout, never the employee. Never run an executable from that directory.
export function upgradeEligible(root: string) {
  const desktop = path.dirname(root)

  if (!existsSync(legacyBearer(desktop)) || existsSync(path.join(root, "legacy-closed"))) return false
  const file = path.join(root, "owner")

  if (existsSync(file) && !desktopOwner(file).upgrading) return false

  if (!lstatSync(path.join(desktop, "drafts.sqlite"), { throwIfNoEntry: false })?.isFile()) return false
  const cli = path.join(desktop, "cli")

  if (!lstatSync(cli, { throwIfNoEntry: false })?.isDirectory()) return false

  const stage =
    process.platform === "win32"
      ? /^opencode2-v(?:0\.0\.0-dev-\d+(?:\.\d+)?|2\.6\.7)-x64(?:-0\.0\.0-dev-\d+(?:\.\d+)?)?\.exe$/
      : /^opencode2-v(?:0\.0\.0-dev-\d+(?:\.\d+)?|2\.6\.7)-arm64(?:-0\.0\.0-dev-\d+(?:\.\d+)?)?$/

  return readdirSync(cli, { withFileTypes: true }).some((entry) => entry.isFile() && stage.test(entry.name))
}

function previous(desktop: string, adapter: string) {
  const file = legacyBearer(desktop)
  const stat = lstatSync(file)

  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 8193 ||
    realpathSync.native(file) !== file ||
    (process.platform === "win32"
      ? spawnSync(adapter, ["legacy", file], { timeout: 3000, windowsHide: true, env: {} }).status !== 0
      : stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
  )
    throw new DesktopAuthError("mismatch")
  const token = readFileSync(file, "utf8")

  if (!/^[!-~]{1,8192}\n$/.test(token)) throw new DesktopAuthError("mismatch")

  return token.trim()
}

// Only the receipt-checked service has the Sigma entitlement configuration.
// Send a single private frame on fd 3. Neither argv nor env carries the login.
const reply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ status: Schema.Literal("verified"), subject: Schema.NonEmptyString }),
      Schema.Struct({ status: Schema.Literals(["rejected", "denied", "unavailable"]) }),
    ]),
  ),
)

export async function verifyEntitlement(service: string, token: string) {
  const child = spawn(service, ["--sigma-desktop-verify"], {
    env: { OPENCODE_CLIENT: "desktop", SystemRoot: process.env.SystemRoot, HOME: process.env.HOME },
    stdio: ["ignore", "pipe", "ignore", "pipe"],
    windowsHide: true,
    timeout: 15000,
  })

  const output = await new Promise<string>((resolve) => {
    const input = child.stdio[3]
    const chunks: Buffer[] = []
    child.once("error", () => resolve(""))
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.once("close", (code) => resolve(code === 0 ? Buffer.concat(chunks).toString() : ""))

    if (input instanceof Writable) input.on("error", () => child.kill()).end("sigma-rune/1 verify\n" + token + "\n")
  })

  const result = Option.getOrUndefined(reply(output))

  if (result?.status !== "verified") throw new DesktopAuthError(result?.status ?? "unavailable")

  return result.subject
}

export async function upgradeEmployee(
  root: string,
  adapter: string,
  service: string,
  request: Request,
  current: () => boolean,
) {
  const desktop = path.dirname(root)
  const owner = enrollment(root, adapter)

  if (!owner && !upgradeEligible(root)) throw new DesktopAuthError("invalid")
  const token = previous(desktop, adapter)

  if (owner) {
    const managed = credential(adapter, "read", owner.id)

    const subject = await verifiedSubject(managed, service, request, owner.subject).catch((error) => {
      if (!(error instanceof DesktopAuthError) || error.reason === "unavailable") throw error

      // Only a different, newer login can replace an expired credential. Its
      // timestamp selects a candidate, never an identity or a grant.
      if (
        error.reason === "rejected" &&
        managed !== token &&
        lstatSync(legacyBearer(desktop)).mtimeMs > lstatSync(path.join(root, "enrolled-" + owner.id)).mtimeMs
      )
        return
      closeLegacy(root)
      owner.retire(adapter)
      throw error
    })

    if (subject) {
      await bindEmployee(root, adapter, subject, request, "rollback")

      if (!current() || !owner.current() || previous(desktop, adapter) !== token) throw new DesktopAuthError("mismatch")
      finishUpgrade(root)

      return
    }
  }

  const eligible = () =>
    owner ? owner.current() : !existsSync(path.join(root, "legacy-closed")) && !enrollment(root, adapter)

  await replaceEnrollment(
    root,
    adapter,
    async () => {
      if (!eligible()) throw new DesktopAuthError("invalid")
      signInLog(root, "legacy-employee")

      const subject = await verifiedSubject(token, service, request, owner?.subject).catch((error) => {
        if (owner && error instanceof DesktopAuthError && error.reason !== "unavailable") {
          closeLegacy(root)
          owner.retire(adapter)
        }

        throw error
      })

      if (!current() || !eligible() || previous(desktop, adapter) !== token) throw new DesktopAuthError("mismatch")
      await bindEmployee(root, adapter, subject, request, "upgrade")

      return token
    },
    () => current() && eligible(),
    () => {
      if (previous(desktop, adapter) !== token) throw new DesktopAuthError("mismatch")
      signInLog(root, "publish")
      // Move the expired marker out of service, but defer blocking credential
      // deletion until the verified successor holds the publication right.
      owner?.unpublish()
    },
  )
  owner?.retire(adapter)
  finishUpgrade(root)
}

async function verifiedSubject(token: string, service: string, request: Request, expected?: string) {
  const employee = await desktopEmployee(token, request)

  if (expected && employee.subject !== expected) throw new DesktopAuthError("mismatch")

  if ((await verifyEntitlement(service, token)) !== employee.subject) throw new DesktopAuthError("mismatch")

  return employee.subject
}

export function finishUpgrade(root: string) {
  serviceConfig(root)
  closeLegacy(root)
  rmSync(legacyBearer(path.dirname(root)), { force: true })
  signInLog(root, "enrolled")
}

export async function bindEmployee(
  root: string,
  adapter: string,
  subject: string,
  request: Request,
  mode: "upgrade" | "interactive" | "development" | "rollback",
) {
  const file = profile(root, adapter)
  checkInterruptedOwner(root, subject)
  const owner = existsSync(file) ? desktopOwner(file) : undefined

  if (owner && owner.subject !== subject) {
    signInLog(root, "owner-mismatch")
    throw new DesktopAuthError("mismatch")
  }

  const desktop = path.dirname(root)

  if ((mode === "interactive" || mode === "rollback") && existsSync(legacyBearer(desktop))) {
    signInLog(root, "legacy-employee")

    const prior = await desktopEmployee(previous(desktop, adapter), request).catch((error) => {
      if (!(error instanceof DesktopAuthError && error.reason === "rejected")) throw error
      signInLog(root, "legacy-expired")
    })

    if (prior && prior.subject !== subject) {
      signInLog(root, "legacy-mismatch")
      throw new DesktopAuthError("mismatch")
    }
  }

  if (!owner) publishMetadata(root, file, { subject, scope: randomUUID(), upgrading: mode === "upgrade" })
  signInLog(root, "configuration")
  const config = path.join(root, "config/opencode/service-eric_dev.json")

  if (!existsSync(config)) {
    mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 })
    const socket = createServer()
    await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve))
    const address = socket.address()
    socket.close()

    if (!address || Predicate.isString(address)) throw new Error("Missing managed port")
    publishMetadata(root, config, { port: address.port })
  }

  if (desktopOwner(file).subject !== subject) throw new DesktopAuthError("mismatch")
  serviceConfig(root)
  signInLog(root, "credential-store")
}

// A hard link publishes a flushed file without replacing a concurrent owner's binding.
// A crash can leave only a private staging name for the next single-instance startup.
function publishMetadata(
  root: string,
  file: string,
  value: ReturnType<typeof desktopOwner> | ReturnType<typeof serviceConfig>,
) {
  const staging = path.join(root, "metadata-" + randomUUID())

  try {
    writeFileSync(staging, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true })
    linkSync(staging, file)
  } finally {
    rmSync(staging, { force: true })
  }
}

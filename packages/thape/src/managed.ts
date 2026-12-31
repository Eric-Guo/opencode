import { execFile, spawnSync } from "node:child_process"
import { createHmac, randomUUID } from "node:crypto"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { Option, Schema } from "effect"
import { registration } from "./desktop-client.js"

const uuid = Schema.String.check(Schema.isUUID())
const owner = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      subject: Schema.NonEmptyString,
      upgrading: Schema.optional(Schema.Boolean),
      scope: uuid,
      workspace: Schema.optional(uuid),
    }),
  ),
)

const config = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      desktopEnrollment: Schema.optional(uuid),
    }),
  ),
)

export function serviceConfig(root: string) {
  const file = path.join(root, "config/opencode/service-eric_dev.json")
  const value = config(metadata(file))
  if (Option.isNone(value)) throw new Error("Invalid managed service configuration")
  return value.value
}

function metadata(file: string) {
  if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) throw new Error("Invalid managed metadata path")
  return readFileSync(file, "utf8")
}

export function desktopOwner(file: string) {
  const value = owner(metadata(file))
  if (Option.isNone(value)) throw new Error("Invalid managed desktop binding")
  return value.value
}

// Reset rotates the enrollment, while workspace paths must stay stable for
// saved projects, drafts and Lite's profile. Never use a workspace ID alone.
export function workspaceRoot(root: string) {
  const accounts = accountDirectory(root)
  const current = path.join(root, "owner")
  if (!accounts || !existsSync(current)) return root

  const binding = desktopOwner(current)
  if (binding.workspace) {
    const workspace = path.join(accounts, binding.workspace, "managed")
    if (desktopOwner(path.join(workspace, "owner")).subject !== binding.subject)
      throw new Error("Workspace belongs to a different employee")
    return workspace
  }

  // Earlier builds kept secondary workspaces directly in accounts/active.
  return originalWorkspace(accounts, binding.subject) ?? root
}

function accountDirectory(root: string) {
  const accounts = path.resolve(root, "../..")
  if (path.basename(accounts) === "accounts" && root === path.join(accounts, "active", "managed")) return accounts
}

function originalWorkspace(accounts: string, subject: string) {
  const original = path.join(accounts, "../managed")
  const file = path.join(original, "owner")
  if (existsSync(file) && desktopOwner(file).subject === subject) return original
}

// Called only after employee and entitlement verification. Prefer the most
// recent matching profile when an older build archived several on reset.
export function employeeWorkspace(root: string, subject: string) {
  const accounts = accountDirectory(root)
  if (!accounts || originalWorkspace(accounts, subject)) return

  const matches = readdirSync(accounts, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || !Schema.is(uuid)(entry.name)) return []
    const dir = path.join(accounts, entry.name, "managed")
    const file = path.join(dir, "owner")
    if (!existsSync(file)) return []
    const binding = Option.getOrUndefined(owner(metadata(file)))
    if (!binding || binding.subject !== subject || binding.workspace) return []
    return [{ id: entry.name, time: lstatSync(file).mtimeMs }]
  })
  return matches.sort((a, b) => b.time - a.time)[0]?.id ?? randomUUID()
}

export function profile(root: string, adapter?: string) {
  if (process.platform === "win32") {
    if (
      !adapter ||
      spawnSync(adapter, ["profile", root], { timeout: 3000, windowsHide: true }).status !== 0 ||
      realpathSync.native(root) !== root
    )
      throw new Error("Managed desktop requires a private Windows profile")
    return path.join(root, "owner")
  }
  const stat = lstatSync(root)
  if (
    process.platform !== "darwin" ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    realpathSync(root) !== root
  )
    throw new Error("Managed desktop requires a private macOS profile")
  return path.join(root, "owner")
}

export class CredentialStoreError extends Error {
  constructor() {
    super("Managed credential store unavailable")
  }
}

export class WithdrawalError extends Error {
  constructor(options?: ErrorOptions) {
    super("Managed enrollment withdrawal incomplete", options)
  }
}

// A nonempty marker is quarantined. Only explicit logout may finish its withdrawal.
function active(marker: string) {
  const stat = lstatSync(marker, { throwIfNoEntry: false })
  return !!stat?.isFile() && stat.size === 0
}

export function enrollment(root: string, adapter?: string, home = root) {
  const file = profile(root, adapter)
  const markers = readdirSync(root).filter((name) => name.startsWith("enrolled-"))
  if (!markers.length) return
  const id = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(markers[0].slice(9))
  if (markers.length !== 1) throw new Error("Ambiguous managed enrollment")
  const binding = desktopOwner(file)
  // The unpackaged development launcher uses its private root as HOME.
  // Packaged clients pass the selected employee’s service home.
  const database =
    home === root
      ? path.join(root, "data/opencode/lite-" + binding.scope + ".db")
      : path.join(home, ".local/share/opencode/opencode-eric_dev.db")
  const marker = path.join(root, markers[0])
  if (!active(marker)) throw new WithdrawalError()
  return {
    ...binding,
    id,
    database,
    lease: database + ".owner",
    current: () => active(marker),
    unpublish: () => withdraw(root, marker, id),
    // A relay denial must let the window server repaint while deletion is pending.
    async deny(adapter: string) {
      withdraw(root, marker, id)
      const file = path.join(root, "cleanup-" + id)
      if (!existsSync(file)) return
      const deletion = promisify(execFile)(adapter, ["delete", id], { timeout: 10000, windowsHide: true, env: {} })
      deletion.child.stdin?.end()
      await deletion
      rmSync(file, { force: true })
    },
    retire(adapter: string) {
      // Never unlink a later login, even for the same employee.
      withdraw(root, marker, id)
      cleanup(root, adapter, id)
    },
  }
}

// The pending file is a single-use publication right. Logout and publication
// compete for the same rename, even while the credential adapter is busy.
export async function replaceEnrollment(
  root: string,
  adapter: string,
  authenticate: () => Promise<string>,
  current: () => boolean,
  replace: () => void,
) {
  profile(root, adapter)
  const id = randomUUID()
  const pending = path.join(root, "pending-" + id)
  const marker = path.join(root, "enrolled-" + id)
  writeFileSync(pending, "", { flag: "wx", mode: 0o600 })
  const token = await authenticate().catch((error) => {
    rmSync(pending, { force: true })
    throw error
  })
  try {
    if (!current() || !active(pending)) throw new Error("Sign-in ended")
    // Keep the host's grant poll running while Keychain is awaiting approval.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(adapter, ["add", id], { timeout: 10000, windowsHide: true, env: {} }, (error) =>
        error ? reject(new CredentialStoreError()) : resolve(),
      )
      child.stdin?.on("error", () => reject(new CredentialStoreError())).end(token)
    })
    if (!current() || !active(pending)) throw new Error("Sign-in ended")
    // A successful write alone does not guarantee the next launcher can read the item.
    const read = promisify(execFile)(adapter, ["read", id], { timeout: 10000, windowsHide: true, env: {} })
    read.child.stdin?.end()
    const stored = await read.catch(() => undefined)
    if (stored?.stdout !== token) throw new CredentialStoreError()
    if (!current() || !active(pending)) throw new Error("Sign-in ended")
    replace()
    renameSync(pending, marker)
  } catch (error) {
    // Concurrent logout can delete before add finishes. Retry deletion even
    // if logout already consumed the pending file and its cleanup record.
    writeFileSync(path.join(root, "cleanup-" + id), "", { mode: 0o600 })
    rmSync(pending, { force: true })
    cleanup(root, adapter, id)
    throw error
  }
}

// A standalone logout exits synchronously. Leave a durable hint for the
// existing registration check even if the directory notification is dropped.
// One trailing newline preserves every JSON field and the file identity.
function notifyOwner(root: string, id: string) {
  const file = path.join(root, "state/opencode/service-eric_dev.json")
  try {
    const published = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!published?.isFile() || published.nlink !== 1n || realpathSync.native(file) !== file) return
    const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW)
    try {
      // Pin the old registration before checking its enrollment. Never create,
      // replace or write through to a successor's registration.
      const opened = fstatSync(fd, { bigint: true })
      if (published.ino !== opened.ino || published.dev !== opened.dev) return
      const service = serviceConfig(root)
      if (service.desktopEnrollment !== id) return
      if (registration(readFileSync(fd, "utf8")).url !== "http://127.0.0.1:" + service.port) return
      writeSync(fd, "\n")
    } finally {
      closeSync(fd)
    }
  } catch {
    // No owner or unwritable state must not prevent offline withdrawal.
  }
}

function withdraw(root: string, marker: string, id: string) {
  const published = marker === path.join(root, "enrolled-" + id)
  try {
    renameSync(marker, path.join(root, "cleanup-" + id))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    // Directory writes can fail while the existing marker is still writable. Invalidate
    // this generation for peers and cold starts without ever creating a missing marker.
    try {
      writeFileSync(marker, "withdrawn", { flag: "r+", flush: true })
    } catch (cause) {
      throw new WithdrawalError({ cause })
    }
    if (published) notifyOwner(root, id)
    throw new WithdrawalError({ cause: error })
  }
  if (published) notifyOwner(root, id)
}

function cleanup(root: string, adapter: string, id: string) {
  const file = path.join(root, "cleanup-" + id)
  if (!existsSync(file)) return
  credential(adapter, "delete", id)
  rmSync(file, { force: true })
}

// Electron owns the single-instance lock before it reclaims writes left by a crash.
// A pending credential is never proof of an authorized login.
export function recoverPending(root: string, adapter: string) {
  profile(root, adapter)
  const files = readdirSync(root)
  for (const name of files) {
    if (name.startsWith("metadata-") && Schema.is(Schema.String.check(Schema.isUUID()))(name.slice(9))) {
      rmSync(path.join(root, name), { force: true })
      continue
    }
    if (!name.startsWith("pending-")) continue
    const id = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(name.slice(8))
    if (active(path.join(root, name)) && files.every((file) => [name, "owner", "config", "sign-in.log"].includes(file)))
      preserveInterrupted(root, files)
    withdraw(root, path.join(root, name), id)
  }
  retryCleanup(root, adapter)
}

// The old writer could die after exclusive creation but before completing JSON.
// Only a first publication with its pending right still present can be identified.
// Preserve the fragment and require any recorded subject prefix to match on retry.
function preserveInterrupted(root: string, files: string[]) {
  if (!files.includes("owner") || !existsSync(path.join(root, "../.thape-sso-bearer-api-key"))) return
  const binding = path.join(root, "owner")
  const service = files.includes("config")
  const file = service ? path.join(root, "config/opencode/service-eric_dev.json") : binding
  if (!existsSync(file)) return
  const stat = lstatSync(file)
  if (stat.nlink !== 1 || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
    return
  const text = metadata(file)
  if (service) {
    if (!'{"port":'.startsWith(text) && !/^\{"port":[1-9]\d{0,4}$/.test(text)) return
    if (!desktopOwner(binding).upgrading) return
    renameSync(file, path.join(root, "interrupted-config"))
    return
  }
  if ('{"subject":"'.startsWith(text) || /^\{"subject":"[a-f0-9]{0,64}$/.test(text))
    renameSync(file, path.join(root, "interrupted-owner"))
}

export function checkInterruptedOwner(root: string, subject: string) {
  const file = path.join(root, "interrupted-owner")
  if (existsSync(file) && !('{"subject":"' + subject).startsWith(metadata(file)))
    throw new Error("Conflicting interrupted desktop binding")
}

export function closeLegacy(root: string) {
  writeFileSync(path.join(root, "legacy-closed"), "", { mode: 0o600, flush: true })
}

export function logoutEnrollment(root: string, adapter: string, generation?: string, packaged = false) {
  profile(root, adapter)
  // Seal the old entry point even if there is no owner yet or cleanup fails.
  // Still withdraw live rights when directory writes have been refused.
  let failed = false
  if (packaged) {
    try {
      closeLegacy(root)
    } catch {
      failed = true
    }
  }

  // Re-scan after revoking pending rights. A winning publication is now
  // visible in the second pass. Withdraw everything before blocking on I/O.
  for (const prefix of ["pending-", "enrolled-"]) {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix)) continue
      const id = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(name.slice(prefix.length))
      // An Electron window can sign out only its own published generation.
      // The standalone launcher deliberately signs out the current account.
      if (prefix === "enrolled-" && generation && id !== generation) continue
      withdraw(root, path.join(root, name), id)
    }
  }
  if (failed) throw new WithdrawalError()
  if (packaged) rmSync(path.join(root, "../.thape-sso-bearer-api-key"), { force: true })
  retryCleanup(root, adapter)
}

function retryCleanup(root: string, adapter: string) {
  for (const name of readdirSync(root)) {
    if (!name.startsWith("cleanup-")) continue
    cleanup(root, adapter, Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(name.slice(8)))
  }
}

export function credential(adapter: string, action: "read" | "delete", id: string) {
  const result = spawnSync(adapter, [action, id], {
    input: "",
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    env: {},
  })
  if (result.status !== 0 || (action === "read" && !result.stdout)) throw new CredentialStoreError()
  return result.stdout
}

// A fresh instance gets its own Basic password. Only the nonce is registered.
export function instancePassword(token: string, instance: string) {
  return createHmac("sha256", token)
    .update("sigma.lite.dev/" + instance)
    .digest("base64url")
}

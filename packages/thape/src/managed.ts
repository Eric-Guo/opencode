import { execFile, spawnSync } from "node:child_process"
import { createHmac, randomUUID } from "node:crypto"
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { Schema } from "effect"

const owner = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ subject: Schema.NonEmptyString, scope: Schema.String.check(Schema.isUUID()) })),
)

export function profile(root: string) {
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

export function enrollment(root: string) {
  const file = profile(root)
  const markers = readdirSync(root).filter((name) => name.startsWith("enrolled-"))
  if (!markers.length) return
  const id = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(markers[0].slice(9))
  if (markers.length !== 1) throw new Error("Ambiguous managed enrollment")
  const binding = owner(readFileSync(file, "utf8"))
  const marker = path.join(root, markers[0])
  return {
    ...binding,
    id,
    lease: path.join(root, "data/opencode/lite-" + binding.scope + ".db.owner"),
    current: () => existsSync(marker),
    // A relay denial must let the window server repaint while deletion is pending.
    async deny(adapter: string) {
      withdraw(root, marker, id)
      const file = path.join(root, "cleanup-" + id)
      if (!existsSync(file)) return
      const deletion = promisify(execFile)(adapter, ["delete", id], { timeout: 10000, env: {} })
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
  profile(root)
  const id = randomUUID()
  const pending = path.join(root, "pending-" + id)
  const marker = path.join(root, "enrolled-" + id)
  writeFileSync(pending, "", { flag: "wx", mode: 0o600 })
  const token = await authenticate().catch((error) => {
    rmSync(pending, { force: true })
    throw error
  })
  try {
    if (!current() || !existsSync(pending)) throw new Error("Sign-in ended")
    // Keep the host's grant poll running while Keychain is awaiting approval.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(adapter, ["add", id], { timeout: 10000, env: {} }, (error) =>
        error ? reject(new Error("Managed Keychain unavailable")) : resolve(),
      )
      child.stdin?.on("error", reject).end(token)
    })
    if (!current() || !existsSync(pending)) throw new Error("Sign-in ended")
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

function withdraw(root: string, marker: string, id: string) {
  try {
    renameSync(marker, path.join(root, "cleanup-" + id))
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
  }
}

function cleanup(root: string, adapter: string, id: string) {
  const file = path.join(root, "cleanup-" + id)
  if (!existsSync(file)) return
  credential(adapter, "delete", id)
  rmSync(file, { force: true })
}

export function logoutEnrollment(root: string, adapter: string, generation?: string) {
  profile(root)
  // Re-scan after revoking pending rights. A winning publication is now
  // visible in the second pass. Withdraw everything before blocking on I/O.
  for (const prefix of ["pending-", "enrolled-", "cleanup-"]) {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix)) continue
      const id = Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(name.slice(prefix.length))
      // An Electron window can sign out only its own published generation.
      // The standalone launcher deliberately signs out the current account.
      if (prefix === "enrolled-" && generation && id !== generation) continue
      if (prefix === "cleanup-") cleanup(root, adapter, id)
      else withdraw(root, path.join(root, name), id)
    }
  }
}

export function credential(adapter: string, action: "read" | "delete", id: string) {
  const result = spawnSync(adapter, [action, id], {
    input: "",
    encoding: "utf8",
    timeout: 10000,
    env: {},
  })
  if (result.status !== 0 || (action === "read" && !result.stdout)) throw new Error("Managed Keychain unavailable")
  return result.stdout
}

// A fresh instance gets its own Basic password. Only the nonce is registered.
export function instancePassword(token: string, instance: string) {
  return createHmac("sha256", token)
    .update("sigma.lite.dev/" + instance)
    .digest("base64url")
}

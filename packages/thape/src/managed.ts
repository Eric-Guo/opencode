import { spawnSync } from "node:child_process"
import { createHmac } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import path from "node:path"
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
    retire(adapter: string) {
      // Never unlink a later login, even for the same employee.
      rmSync(marker, { force: true })
      credential(adapter, "delete", id)
    },
  }
}

export function credential(adapter: string, action: "read" | "add" | "delete", id: string, input?: string) {
  const result = spawnSync(adapter, [action, id], {
    input: input ?? "",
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

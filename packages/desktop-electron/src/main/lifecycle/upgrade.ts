import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { desktopOwner } from "@opencode/thape/managed"
import { desktopEmployee } from "@opencode/thape/sso"
import { signInLog } from "./sign-in-log"

export function legacyBearer(desktop: string) {
  return path.join(desktop, ".thape-sso-bearer-api-key")
}

// A fresh interactive login authorizes enrollment. A prior bearer can only prove
// ownership of the existing desktop. Never enroll it or pass it to the extension.
export async function bindEmployee(
  file: string,
  subject: string,
  request: Parameters<typeof desktopEmployee>[1],
  desktop?: string,
) {
  const root = path.dirname(file)
  const owner = existsSync(file) ? desktopOwner(file) : undefined

  if (owner && owner.subject !== subject) {
    signInLog(root, "owner-mismatch")
    throw new Error("A different employee requires a separate profile")
  }

  if (desktop) {
    const bearer = legacyBearer(desktop)
    const prior = existsSync(bearer) ? await verifyLegacy(root, bearer, request) : undefined

    if (prior && prior.subject !== subject) {
      signInLog(root, "legacy-mismatch")
      throw new Error("Legacy profile belongs to another employee")
    }
  }

  // The enrollment binds credentials. Session history belongs to the OS user
  // and is selected on every launch, including for pre-existing enrollments.
  if (!owner) writeFileSync(file, JSON.stringify({ subject, scope: randomUUID() }), { mode: 0o600, flag: "wx" })
}

async function verifyLegacy(root: string, file: string, request: Parameters<typeof desktopEmployee>[1]) {
  const stat = lstatSync(file)

  if (!stat.isFile() || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
    throw new Error("Invalid legacy desktop binding")
  const expired = new Error("Expired legacy login")
  signInLog(root, "legacy-employee")

  return desktopEmployee(readFileSync(file, "utf8").trim(), async (url, init) => {
    const response = await request(url, init)
    signInLog(root, "legacy-employee", response.status)

    if (response.status === 401) throw expired

    return response
  }).catch((error) => {
    if (error !== expired) throw error
    signInLog(root, "legacy-expired")

    return undefined
  })
}

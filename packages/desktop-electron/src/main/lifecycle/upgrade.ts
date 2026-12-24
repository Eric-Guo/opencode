import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { desktopOwner } from "@opencode/thape/managed"
import { desktopEmployee } from "@opencode/thape/sso"
import { Schema } from "effect"
import { hasExistingAppState } from "../storage/install-state"
import { ownerAlive } from "../../../../client/src/service-provenance"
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
  previous?: { desktop: string; data: string; state: string; home: string },
) {
  const root = path.dirname(file)
  const owner = existsSync(file) ? desktopOwner(file) : undefined

  if (owner && owner.subject !== subject) {
    signInLog(root, "owner-mismatch")
    throw new Error("A different employee requires a separate profile")
  }

  const scope = owner?.scope ?? randomUUID()

  if (previous) {
    const bearer = legacyBearer(previous.desktop)
    const present = existsSync(bearer)
    const prior = present ? await verifyLegacy(root, bearer, request) : undefined

    if (prior && prior.subject !== subject) {
      signInLog(root, "legacy-mismatch")
      throw new Error("Legacy profile belongs to another employee")
    }

    if (owner) {
      // A rollback may have written another employee's data into the original desktop.
      if (!owner.isolated && present && !prior) throw new Error("Unverified rollback account")

      return
    }

    const database = path.join(previous.data, "opencode", "opencode-eric_dev.db")

    // A verified new login proves who is signing in, not who created old data.
    // Keep unbound stores intact and start with separate desktop and project roots.
    if (
      !prior &&
      (present || existsSync(path.join(previous.home, "agent7777")) || needsIsolation(previous.desktop, database))
    ) {
      signInLog(root, "legacy-preserved")
      writeFileSync(file, JSON.stringify({ subject, scope, isolated: true }), { mode: 0o600, flag: "wx" })

      return
    }

    if (prior && existsSync(database)) {
      const registration = path.join(previous.state, "opencode", "service-eric_dev.json")

      if (existsSync(registration)) {
        const info = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              pid: Schema.Int.check(Schema.isGreaterThan(1)),
              url: Schema.String,
              version: Schema.String,
              windowsStarted: Schema.optional(Schema.String),
            }),
          ),
        )(readFileSync(registration, "utf8"))

        if ((await ownerAlive(info)) !== false) {
          signInLog(root, "legacy-service-active")
          throw new Error("Stop the previous desktop service before upgrading")
        }
      }

      signInLog(root, "snapshot")

      if (!lstatSync(database).isFile()) throw new Error("Invalid previous desktop database")
      // Use a consistent SQLite snapshot (including committed WAL pages). Publish
      // the owner only after the snapshot is complete. Leave the old DB for rollback.
      const { backup, DatabaseSync } = await import("node:sqlite")
      const target = path.join(root, "data/opencode", "lite-" + scope + ".db")
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
      const source = new DatabaseSync(database, { readOnly: true })

      try {
        await backup(source, target + ".partial")
        renameSync(target + ".partial", target)
      } finally {
        source.close()
        rmSync(target + ".partial", { force: true })
      }
    }
  }

  if (!owner) writeFileSync(file, JSON.stringify({ subject, scope }), { mode: 0o600, flag: "wx" })
}

function needsIsolation(desktop: string, database: string) {
  const entries = readdirSync(desktop, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    directory: entry.isDirectory(),
  }))

  return (
    existsSync(database) ||
    hasExistingAppState(entries) ||
    entries.some((entry) =>
      ["Partitions", "Local Storage", "IndexedDB", "Cookies", "Network", "Session Storage"].includes(entry.name),
    )
  )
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

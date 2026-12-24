import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { desktopEmployee } from "@opencode/thape/sso"
import { Schema } from "effect"
import { hasExistingAppState } from "../storage/install-state"
import { ownerAlive } from "../../../../client/src/service-provenance"

const binding = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ subject: Schema.NonEmptyString, scope: Schema.String.check(Schema.isUUID()) })),
)

export function legacyBearer(desktop: string) {
  return path.join(desktop, ".thape-sso-bearer-api-key")
}

// A fresh interactive login authorizes enrollment. A prior bearer can only prove
// ownership of the existing desktop. Never enroll it or pass it to the extension.
export async function bindEmployee(
  file: string,
  subject: string,
  request: Parameters<typeof desktopEmployee>[1],
  previous?: { desktop: string; data: string; state: string },
) {
  const owner = existsSync(file) ? binding(readFileSync(file, "utf8")) : undefined

  if (owner && owner.subject !== subject) throw new Error("A different employee requires a separate profile")
  const scope = owner?.scope ?? randomUUID()

  if (previous) {
    const bearer = legacyBearer(previous.desktop)

    if (existsSync(bearer)) {
      const stat = lstatSync(bearer)

      if (!stat.isFile() || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
        throw new Error("Invalid legacy desktop binding")
      const prior = await desktopEmployee(readFileSync(bearer, "utf8").trim(), request)

      if (prior.subject !== subject) throw new Error("Legacy profile belongs to another employee")
    } else if (
      !owner &&
      hasExistingAppState(
        readdirSync(previous.desktop, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          directory: entry.isDirectory(),
        })),
      )
    )
      throw new Error("Cannot establish previous desktop ownership")

    if (owner) return
    const database = path.join(previous.data, "opencode", "opencode-eric_dev.db")

    if (existsSync(bearer) && existsSync(database)) {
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

        if ((await ownerAlive(info)) !== false) throw new Error("Stop the previous desktop service before upgrading")
      }

      if (!lstatSync(database).isFile()) throw new Error("Invalid previous desktop database")
      // Use a consistent SQLite snapshot (including committed WAL pages). Publish
      // the owner only after the snapshot is complete. Leave the old DB for rollback.
      const { backup, DatabaseSync } = await import("node:sqlite")
      const target = path.join(path.dirname(file), "data/opencode", "lite-" + scope + ".db")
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

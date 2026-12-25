import { appendFileSync, lstatSync, writeFileSync } from "node:fs"
import path from "node:path"

// Enrollment runs before desktop logging starts. Only fixed events and HTTP
// status codes may reach disk, never exceptions, identities or response bodies.
type Event =
  | "begin"
  | "sso"
  | "employee"
  | "profile"
  | "owner-mismatch"
  | "legacy-employee"
  | "legacy-mismatch"
  | "legacy-expired"
  | "legacy-service-active"
  | "shared-history"
  | "service-staging"
  | "service-starting"
  | "service-exited"
  | "service-found"
  | "service-warming"
  | "service-timeout"
  | "service-grant"
  | "startup-dialog-failed"
  | "configuration"
  | "credential-store"
  | "publish"
  | "enrolled"
  | "failed"
  | "startup-failed"
  | "attach"
  | "attached"

type DiagnosticFields = Record<string, string | number | undefined>

export function signInLog(root: string, event: Event, status?: number) {
  writeDiagnostic(root, "sign-in.log", { event, status })
}

export function writeDiagnostic(root: string, name: "sign-in.log" | "lite.log", fields: DiagnosticFields) {
  try {
    const file = path.join(root, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })

    if (stat && !stat.isFile()) return
    const line = JSON.stringify({ time: new Date().toISOString(), ...fields }) + "\n"

    if (stat && stat.size > 65536) writeFileSync(file, line, { mode: 0o600 })
    else appendFileSync(file, line, { mode: 0o600 })
  } catch {
    // A read-only profile must not mask the original sign-in outcome.
  }
}

import { app, net } from "electron"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { desktopEmployee } from "@opencode/thape/sso"
import { Schema } from "effect"

export function withdraw(root: string) {
  rmSync(path.join(root, "employee"), { force: true })
}

export async function confirmEmployee(root: string) {
  if (!path.isAbsolute(root) || app.getPath("userData") !== path.join(root, "desktop"))
    throw new Error("Managed desktop requires a dedicated profile")
  const token = process.env.THAPE_SSO_BEARER_API_KEY
  const employee = token && (await desktopEmployee(token, (url, init) => net.fetch(url, init)).catch(() => undefined))

  if (!employee || token !== process.env.THAPE_SSO_BEARER_API_KEY) {
    withdraw(root)
    throw new Error("Employee verification unavailable")
  }

  const owner = path.join(root, "owner")

  if (!existsSync(owner))
    writeFileSync(owner, JSON.stringify({ subject: employee, scope: randomUUID() }), { mode: 0o600, flag: "wx" })

  const binding = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ subject: Schema.String })))(
    readFileSync(owner, "utf8"),
  )

  if (binding.subject !== employee) {
    withdraw(root)
    throw new Error("A different employee requires a separate desktop profile")
  }

  const file = path.join(root, "employee")
  writeFileSync(file + ".new", employee, { mode: 0o600 })
  renameSync(file + ".new", file)

  // The extension replaces the active token on sign-in and clears it on rejection.
  // Ordinary quit leaves the service to continue its own independent renewal.
  const monitor = setInterval(() => {
    if (token === process.env.THAPE_SSO_BEARER_API_KEY) return
    clearInterval(monitor)
    withdraw(root)
  }, 100)

  monitor.unref()
}

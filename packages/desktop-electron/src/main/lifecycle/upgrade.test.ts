import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { enrollment, logoutEnrollment } from "@opencode/thape/managed"
import { legacyBearer, upgradeEligible, upgradeEmployee } from "./upgrade"

test.skipIf(process.platform !== "darwin")("only an unconsumed desktop upgrade can request continuation", async () => {
  const desktop = realpathSync(mkdtempSync(path.join(tmpdir(), "upgrade-")))
  const root = path.join(desktop, "managed")
  const file = legacyBearer(desktop)

  try {
    mkdirSync(root, { mode: 0o700 })
    writeFileSync(file, "fixture\n", { mode: 0o600 })
    expect(upgradeEligible(root)).toBe(false)
    mkdirSync(path.join(desktop, "cli"))
    writeFileSync(path.join(desktop, "cli/opencode2-v0.0.0-dev-202612230730-arm64"), "")
    writeFileSync(path.join(desktop, "drafts.sqlite"), "draft")
    expect(upgradeEligible(root)).toBe(true)

    for (const [status, reason] of [
      [503, "unavailable"],
      [401, "rejected"],
      [403, "denied"],
    ] as const) {
      const request = async () => new Response(null, { status })
      await expect(upgradeEmployee(root, "/usr/bin/true", "/usr/bin/false", request, () => true)).rejects.toMatchObject(
        { reason },
      )
      expect(enrollment(root)).toBeUndefined()
      expect(await Bun.file(file).text()).toBe("fixture\n")
    }

    const owner = path.join(root, "owner")
    writeFileSync(owner, JSON.stringify({ subject: "employee", scope: randomUUID() }))
    expect(upgradeEligible(root)).toBe(false)
    rmSync(owner)
    logoutEnrollment(root, "/usr/bin/true", undefined, true)
    writeFileSync(file, "fixture\n", { mode: 0o600 })
    expect(upgradeEligible(root)).toBe(false)
  } finally {
    rmSync(desktop, { recursive: true, force: true })
  }
})

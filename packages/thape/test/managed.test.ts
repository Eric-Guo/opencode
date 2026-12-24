import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { enrollment } from "../src/managed"

test.skipIf(process.platform !== "darwin")("withdrawal survives deletion failure and cannot retire a successor", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
  const id = randomUUID()
  try {
    writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: "fixture", scope: randomUUID() }))
    writeFileSync(path.join(root, "enrolled-" + id), "")
    const previous = enrollment(root)
    expect(() => previous?.retire("/usr/bin/false")).toThrow()
    expect(enrollment(root)).toBeUndefined()
    expect(existsSync(path.join(root, "cleanup-" + id))).toBe(true)
    const next = randomUUID()
    writeFileSync(path.join(root, "enrolled-" + next), "")
    previous?.retire("/usr/bin/true")
    expect(enrollment(root)?.id).toBe(next)
    expect(existsSync(path.join(root, "cleanup-" + id))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

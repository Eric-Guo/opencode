import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { enrollment, logoutEnrollment, replaceEnrollment } from "../src/managed"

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
    logoutEnrollment(root, "/usr/bin/true", id)
    expect(enrollment(root)?.id).toBe(next)
    expect(existsSync(path.join(root, "cleanup-" + id))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "darwin")(
  "a pending add yields to withdrawal and cleans up only its own generation",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
    try {
      const adapter = path.join(root, "adapter")
      writeFileSync(
        adapter,
        `#!/bin/sh
cd "$(dirname "$0")" || exit 1
if [ "$1" = add ]; then
  touch started
  while [ ! -f release ]; do sleep 0.01; done
  touch "item-$2"
else
  if [ -f "item-$2" ]; then unlink "item-$2"; fi
fi
`,
        { mode: 0o700 },
      )
      const next = randomUUID()
      writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: "fixture", scope: randomUUID() }))
      const result = replaceEnrollment(
        root,
        adapter,
        async () => "fixture",
        () => true,
        () => {},
      ).catch(() => "withdrawn")
      const started = path.join(root, "started")
      const deadline = Date.now() + 2000
      while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(5)
      expect(existsSync(started)).toBe(true)
      logoutEnrollment(root, adapter)
      writeFileSync(path.join(root, "enrolled-" + next), "")
      writeFileSync(path.join(root, "release"), "")
      expect(await result).toBe("withdrawn")
      expect(enrollment(root)?.id).toBe(next)
      expect(readdirSync(root).sort()).toEqual(["adapter", "enrolled-" + next, "owner", "release", "started"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "a refused marker rename locks peers before credential cleanup",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
    const id = randomUUID()
    try {
      writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: "fixture", scope: randomUUID() }))
      writeFileSync(path.join(root, "enrolled-" + id), "")
      const previous = enrollment(root)!
      const peer = enrollment(root)!
      chmodSync(root, 0o500)
      await expect(previous.deny("/usr/bin/false")).rejects.toThrow()
      expect(peer.current()).toBe(false)
      expect(() => enrollment(root)).toThrow("withdrawal")
      expect(existsSync(path.join(root, "cleanup-" + id))).toBe(false)
      chmodSync(root, 0o700)
      logoutEnrollment(root, "/usr/bin/true", id)
      const next = randomUUID()
      writeFileSync(path.join(root, "enrolled-" + next), "")
      await previous.deny("/usr/bin/false")
      expect(enrollment(root)?.id).toBe(next)
    } finally {
      chmodSync(root, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "explicit packaged logout consumes upgrade eligibility even before publication",
  async () => {
    const desktop = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
    const root = path.join(desktop, "managed")
    mkdirSync(root, { mode: 0o700 })
    const file = path.join(desktop, ".thape-sso-bearer-api-key")
    writeFileSync(file, "fixture")
    try {
      const gate = Promise.withResolvers<string>()
      const start = replaceEnrollment(
        root,
        "/usr/bin/true",
        async (assertPending) => {
          assertPending()
          await gate.promise
          assertPending()
          throw new Error("Withdrawn attempt reached metadata setup")
        },
        () => true,
        () => {},
      )
      logoutEnrollment(root, "/usr/bin/true", undefined, true)
      gate.resolve("fixture")
      await expect(start).rejects.toThrow("Sign-in ended")
      expect(enrollment(root)).toBeUndefined()
      expect(existsSync(file)).toBe(false)
      expect(existsSync(path.join(root, "legacy-closed"))).toBe(true)
    } finally {
      rmSync(desktop, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "logout leaves the service registration untouched even when credential cleanup fails",
  () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
    try {
      const id = randomUUID()
      const config = path.join(root, "config/opencode/service-eric_dev.json")
      const file = path.join(root, "state/opencode/service-eric_dev.json")
      mkdirSync(path.dirname(config), { recursive: true })
      mkdirSync(path.dirname(file), { recursive: true })
      const info = { id: randomUUID(), pid: process.pid, version: "fixture", url: "http://127.0.0.1:4321" }
      writeFileSync(file, JSON.stringify(info), { mode: 0o600 })
      const original = lstatSync(file, { bigint: true })
      writeFileSync(config, JSON.stringify({ port: 4321, desktopEnrollment: id }))
      writeFileSync(path.join(root, "enrolled-" + id), "")
      expect(() => logoutEnrollment(root, "/usr/bin/false", id)).toThrow()
      expect(existsSync(path.join(root, "cleanup-" + id))).toBe(true)
      expect(readFileSync(file, "utf8")).toBe(JSON.stringify(info))
      logoutEnrollment(root, "/usr/bin/true", id)
      expect(lstatSync(file, { bigint: true }).mtimeNs).toBe(original.mtimeNs)
      expect(lstatSync(file, { bigint: true }).ino).toBe(original.ino)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")("startup refuses ambiguous enrollment and selects the sole survivor", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
  try {
    const first = randomUUID()
    const second = randomUUID()
    writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: "fixture", scope: randomUUID() }))
    expect(enrollment(root)).toBeUndefined()
    writeFileSync(path.join(root, "enrolled-" + first), "")
    const original = enrollment(root)!
    expect(original.id).toBe(first)
    writeFileSync(path.join(root, "enrolled-" + second), "")
    expect(() => enrollment(root)).toThrow("Ambiguous")
    expect(original.current()).toBe(false)
    rmSync(path.join(root, "enrolled-" + first))
    expect(original.current()).toBe(false)
    expect(enrollment(root)?.id).toBe(second)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "darwin")("a stale observer cannot withdraw or clean up a replacement", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
  const id = randomUUID()
  const marker = path.join(root, "enrolled-" + id)
  try {
    writeFileSync(path.join(root, "owner"), JSON.stringify({ subject: "fixture", scope: randomUUID() }))
    writeFileSync(marker, "")
    const stale = enrollment(root)!
    const replacement = path.join(root, "pending-" + id)
    writeFileSync(replacement, "")
    expect(stale.current()).toBe(true)
    renameSync(replacement, marker)
    const fresh = enrollment(root)!
    // A previous cleanup record must not authorize deletion of the new credential.
    writeFileSync(path.join(root, "cleanup-" + id), "")
    await stale.deny("/usr/bin/false")
    stale.retire("/usr/bin/false")
    expect(() => stale.unpublish()).toThrow("withdrawal")
    expect(stale.current()).toBe(false)
    expect(fresh.current()).toBe(true)
    expect(enrollment(root)?.id).toBe(id)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "darwin")("live checks fail closed when account reset moves the profile", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))
  const profile = path.join(root, "active")
  try {
    mkdirSync(profile, { mode: 0o700 })
    writeFileSync(path.join(profile, "owner"), JSON.stringify({ subject: "fixture", scope: randomUUID() }))
    writeFileSync(path.join(profile, "enrolled-" + randomUUID()), "")
    const previous = enrollment(profile)!
    renameSync(profile, path.join(root, "archived"))
    expect(previous.current()).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

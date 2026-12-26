import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { credential, enrollment, logoutEnrollment, recoverPending } from "@opencode/thape/managed"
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

function profileFixture() {
  const desktop = realpathSync(mkdtempSync(path.join(tmpdir(), "upgrade-")))
  const root = path.join(desktop, "managed")
  const file = legacyBearer(desktop)
  const adapter = path.join(desktop, "adapter")
  const service = path.join(desktop, "service")
  const subject = createHash("sha256").update("sigma.rune.dev/v1/fixture").digest("hex")
  mkdirSync(root, { mode: 0o700 })
  mkdirSync(path.join(desktop, "cli"))
  writeFileSync(path.join(desktop, "cli/opencode2-v2.6.7-arm64"), "")
  writeFileSync(path.join(desktop, "drafts.sqlite"), "draft")
  writeFileSync(file, "legacy\n", { mode: 0o600 })
  writeFileSync(
    adapter,
    `#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$1" in
  add) test ! -f refuse && cat > "item-$2" ;;
  read) test ! -f unavailable && cat "item-$2" ;;
  delete) test ! -f block-delete || exit 1; rm -f "item-$2" ;;
esac
`,
    { mode: 0o700 },
  )
  writeFileSync(
    service,
    `#!/bin/sh
read -r frame <&3 && read -r item <&3 || exit 1
if test -f "$(dirname "$0")/$item-denied"; then
  echo '{"status":"denied"}'
else
  echo '{"status":"verified","subject":"${subject}"}'
fi
`,
    { mode: 0o700 },
  )

  const request = async (_url: string, init: RequestInit) => {
    const item = new Headers(init.headers).get("Authorization")?.slice(7)

    const status = await Bun.file(path.join(desktop, item + "-status"))
      .text()
      .catch(() => "200")

    return Response.json(
      { clerk_code: status === "other" ? "other" : "fixture" },
      { status: status === "other" ? 200 : Number(status) },
    )
  }

  return {
    desktop,
    root,
    file,
    adapter,
    service,
    subject,
    request,
    resume: () => upgradeEmployee(root, adapter, service, request, () => true),
    [Symbol.dispose]() {
      rmSync(desktop, { recursive: true, force: true })
    },
  }
}

test.skipIf(process.platform !== "darwin")(
  "incomplete service metadata cannot consume the original login",
  async () => {
    for (const data of ["", '{"port":', '{"port":0}', '{"port":65536}', '{"other":true}']) {
      using f = profileFixture()
      const config = path.join(f.root, "config/opencode/service-eric_dev.json")
      mkdirSync(path.dirname(config), { recursive: true })
      writeFileSync(config, data)
      await expect(f.resume()).rejects.toThrow()
      expect(enrollment(f.root)).toBeUndefined()
      expect(await Bun.file(f.file).text()).toBe("legacy\n")
      expect(await Bun.file(config).text()).toBe(data)
    }
  },
)

test.skipIf(process.platform !== "darwin")("a failed credential read-back leaves the upgrade retryable", async () => {
  using f = profileFixture()
  const unavailable = path.join(f.desktop, "unavailable")
  writeFileSync(unavailable, "")
  await expect(f.resume()).rejects.toThrow()
  expect(enrollment(f.root)).toBeUndefined()
  expect(upgradeEligible(f.root)).toBe(true)
  rmSync(unavailable)
  await f.resume()
  expect(enrollment(f.root)?.subject).toBe(f.subject)
  expect(existsSync(f.file)).toBe(false)
})

test.skipIf(process.platform !== "darwin")(
  "a rollback keeps a usable enrollment or verifies a newer same-employee replacement before cleanup",
  async () => {
    const cases = [
      ["matching", "", "keep"],
      ["legacy-status", "401", "keep"],
      ["managed-status", "401", "replace"],
      ["unavailable", "", "locked"],
      ["managed-status", "503", "locked"],
      ["legacy-status", "503", "locked"],
      ["legacy-status", "other", "locked"],
      ["managed-status", "other", "withdraw"],
      ["managed-denied", "", "withdraw"],
      ["managed-status", "403", "withdraw"],
    ] as const

    await Promise.all(
      cases.map(async ([condition, value, outcome]) => {
        using f = profileFixture()
        const id = randomUUID()
        const marker = path.join(f.root, "enrolled-" + id)
        writeFileSync(path.join(f.root, "owner"), JSON.stringify({ subject: f.subject, scope: randomUUID() }))
        writeFileSync(path.join(f.root, "legacy-closed"), "")
        writeFileSync(marker, "")
        utimesSync(marker, 1, 1)
        writeFileSync(path.join(f.desktop, "item-" + id), "managed")
        writeFileSync(path.join(f.desktop, condition), value)

        if (outcome === "locked" || outcome === "withdraw") {
          await expect(f.resume()).rejects.toThrow()
          expect(enrollment(f.root)?.id).toBe(outcome === "locked" ? id : undefined)
          expect(existsSync(f.file)).toBe(true)
          expect(upgradeEligible(f.root)).toBe(false)

          return
        }

        await f.resume()
        const owner = enrollment(f.root)!
        expect(owner.subject).toBe(f.subject)
        expect(owner.id === id).toBe(outcome === "keep")
        expect(credential(f.adapter, "read", owner.id)).toBe(outcome === "keep" ? "managed" : "legacy")
        expect(existsSync(f.file)).toBe(false)
        writeFileSync(f.file, "legacy\n", { mode: 0o600 })
        await f.resume()
        expect(enrollment(f.root)?.id).toBe(owner.id)
        logoutEnrollment(f.root, f.adapter, owner.id, true)
        writeFileSync(f.file, "legacy\n", { mode: 0o600 })
        await expect(f.resume()).rejects.toThrow()
        expect(enrollment(f.root)).toBeUndefined()
        expect(await Bun.file(path.join(f.desktop, "drafts.sqlite")).text()).toBe("draft")
      }),
    )
  },
)

test.skipIf(process.platform !== "darwin")(
  "rejected generations cannot fall back to an older or denied login, or lose a replacement on cleanup failure",
  async () => {
    for (const failure of ["older", "legacy-denied", "refuse", "block-delete"]) {
      using f = profileFixture()
      const id = randomUUID()
      const marker = path.join(f.root, "enrolled-" + id)
      writeFileSync(path.join(f.root, "owner"), JSON.stringify({ subject: f.subject, scope: randomUUID() }))
      writeFileSync(path.join(f.root, "legacy-closed"), "")
      writeFileSync(marker, "")
      utimesSync(failure === "older" ? f.file : marker, 1, 1)
      writeFileSync(path.join(f.desktop, "item-" + id), "managed")
      writeFileSync(path.join(f.desktop, "managed-status"), "401")
      writeFileSync(path.join(f.desktop, failure), "")
      await expect(f.resume()).rejects.toThrow()
      expect(existsSync(f.file)).toBe(true)
      const owner = enrollment(f.root)

      if (failure === "block-delete") {
        expect(owner).toBeDefined()
        expect(owner?.id).not.toBe(id)
        continue
      }

      expect(owner?.id).toBe(failure === "refuse" ? id : undefined)
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "a crashed first upgrade can recover a private unfinished write without adopting unrelated metadata",
  async () => {
    for (const [name, data, retry] of [
      ["owner", "", true],
      ["owner", '{"subject', true],
      ["owner", '{"subject":"abcd', false],
      ["owner", '{"unknown":', false],
      ["config", "", true],
      ["config", '{"port":12', true],
      ["config", '{"unrelated":', false],
    ] as const) {
      using f = profileFixture()
      const owner = path.join(f.root, "owner")
      const file = name === "owner" ? owner : path.join(f.root, "config/opencode/service-eric_dev.json")
      writeFileSync(path.join(f.root, "pending-" + randomUUID()), "", { mode: 0o600 })

      if (name === "config") {
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(owner, JSON.stringify({ subject: f.subject, scope: randomUUID(), upgrading: true }))
      }

      writeFileSync(file, data, { mode: 0o600 })
      recoverPending(f.root, f.adapter)

      if (retry) {
        await f.resume()
        expect(enrollment(f.root)?.subject).toBe(f.subject)
        expect(existsSync(f.file)).toBe(false)
        continue
      }

      await expect(f.resume()).rejects.toThrow()
      expect(existsSync(f.file)).toBe(true)
      expect(enrollment(f.root)).toBeUndefined()
    }
  },
)

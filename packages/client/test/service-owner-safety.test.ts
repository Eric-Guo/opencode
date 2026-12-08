import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Service } from "../src/effect/service"
import { discover, stop } from "../src/promise/service"
import { serviceFixture, stoppedExitCode } from "./fixture/service-fixture"

const variants = [
  {
    name: "effect",
    discover: (file: string) => run(Service.discover({ file })),
    stop: (file: string) => run(Service.stop({ file, pty: "handoff" })),
  },
  {
    name: "promise",
    discover: (file: string) => discover({ file }),
    stop: (file: string) => stop({ file, pty: "handoff" }),
  },
]

for (const variant of variants) {
  test.skipIf(process.platform !== "linux")(
    `${variant.name}: legacy owner is never probed, signalled, or rewritten`,
    async () => {
      await using fixture = await serviceFixture()
      const child = fixture.spawn("hanging")
      await fixture.waitForFile()
      const { provenance: _provenance, ...info } = await Bun.file(fixture.registration).json()
      await writeFile(fixture.registration, JSON.stringify(info))
      await expect(variant.discover(fixture.registration)).rejects.toThrow("Legacy service registration")
      await expect(variant.stop(fixture.registration)).rejects.toThrow("Legacy service registration")
      expect(child.exitCode).toBe(null)
      expect(await Bun.file(fixture.registration + ".requests").exists()).toBe(false)
      expect(await Bun.file(fixture.registration).json()).toEqual(info)
    },
  )

  test.skipIf(process.platform !== "linux")(`${variant.name}: reused PID is not probed or signalled`, async () => {
    await using fixture = await serviceFixture()
    const child = fixture.spawn("hanging")
    await fixture.waitForFile()
    const info = await Bun.file(fixture.registration).json()
    info.provenance.started = "0"
    await writeFile(fixture.registration, JSON.stringify(info))
    expect(await variant.discover(fixture.registration)).toBeUndefined()
    await variant.stop(fixture.registration)
    expect(child.exitCode).toBe(null)
    expect(await Bun.file(fixture.registration + ".requests").exists()).toBe(false)
    expect(await Bun.file(fixture.registration).json()).toEqual(info)
  })

  test.skipIf(process.platform !== "linux")(
    `${variant.name}: malformed process identity is not treated as a dead owner`,
    async () => {
      await using fixture = await serviceFixture()
      fixture.spawn("hanging")
      await fixture.waitForFile()
      const info = await Bun.file(fixture.registration).json()
      info.provenance.started = "invalid"
      await writeFile(fixture.registration, JSON.stringify(info))
      await expect(variant.stop(fixture.registration)).rejects.toThrow("Invalid service process identity")
      expect(await Bun.file(fixture.registration).json()).toEqual(info)
    },
  )

  test.skipIf(process.platform !== "win32")(
    `${variant.name}: stopping a stale Windows registration leaves a reused PID alive`,
    async () => {
      await using fixture = await serviceFixture()
      const child = fixture.spawn("graceful")
      await fixture.waitForFile()
      const original = await Bun.file(fixture.registration).json()
      using listener = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => Response.json({ pid: process.pid, version: original.version }),
      })

      for (const windowsStarted of [undefined, "0"]) {
        const stale = JSON.stringify({ ...original, url: listener.url.origin, windowsStarted })
        await writeFile(fixture.registration, stale)
        expect(await variant.discover(fixture.registration)).toBeUndefined()
        await variant.stop(fixture.registration)
        expect((await fetch(new URL("/api/info", original.url))).ok).toBe(true)
        expect(await Bun.file(fixture.registration).text()).toBe(stale)
      }

      // The same legacy record can safely stop its owner when its health endpoint identifies it.
      await writeFile(fixture.registration, JSON.stringify({ ...original, windowsStarted: undefined }))
      await variant.stop(fixture.registration)
      expect(await child.exited).toBe(stoppedExitCode)
    },
  )
}

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)))
}

// Container seccomp policies can deny unshare even when the executable is installed.
const canUnshare =
  process.platform === "linux" &&
  Boolean(Bun.which("unshare")) &&
  Bun.spawnSync(["unshare", "-Urnpf", "--kill-child", "true"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0

test.skipIf(!canUnshare)("inherited ancestor procfs is not trusted as the caller's PID namespace", async () => {
  const child = Bun.spawn(
    ["unshare", "-Urnpf", "--kill-child", process.execPath, join(import.meta.dir, "fixture/service-provenance.ts")],
    { stdout: "pipe", stderr: "pipe" },
  )
  try {
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain("/proc uses a different PID namespace")
  } finally {
    child.kill("SIGKILL")
    await child.exited
  }
})

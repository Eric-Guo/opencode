import { afterAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { machOExecutable, STOCK } from "../test/fixture/macho"
import { setMachOUuid } from "./macho-uuid"

const directory = await mkdtemp(path.join(os.tmpdir(), "macho-uuid-"))

afterAll(() => rm(directory, { recursive: true, force: true }))

async function rewrite(seed: string) {
  const file = path.join(directory, seed.replaceAll(" ", "_"))
  await writeFile(file, machOExecutable())
  const uuid = await setMachOUuid(file, seed)

  return { uuid, bytes: await readFile(file) }
}

test("gives each channel, version and architecture its own stable LC_UUID", async () => {
  const seeds = [
    "ai.opencode.desktop 2.4.2 arm64",
    "ai.opencode.desktop 2.4.2 x64",
    "ai.opencode.desktop 2.4.3 arm64",
    "ai.opencode.desktop.beta 2.4.2 arm64",
    "ai.opencode.desktop.dev 2.4.2 arm64",
  ]

  const results = await Promise.all(seeds.map(rewrite))
  const original = machOExecutable()

  for (const result of results) {
    expect(result.bytes.subarray(64, 80).toString("hex")).toBe(result.uuid)
    expect(result.uuid).not.toBe(STOCK.toString("hex"))
    // Only the UUID changes.
    expect(Buffer.concat([result.bytes.subarray(0, 64), result.bytes.subarray(80)])).toEqual(
      Buffer.concat([original.subarray(0, 64), original.subarray(80)]),
    )
  }

  expect(new Set(results.map((result) => result.uuid)).size).toBe(seeds.length)
  expect((await rewrite(seeds[0])).uuid).toBe(results[0].uuid)
})

test("refuses a file that is not a thin 64-bit Mach-O", async () => {
  const file = path.join(directory, "universal")
  await writeFile(file, Buffer.concat([Buffer.from("cafebabe00000002", "hex"), Buffer.alloc(64)]))
  await expect(setMachOUuid(file, "seed")).rejects.toThrow("is not a thin 64-bit Mach-O")
})

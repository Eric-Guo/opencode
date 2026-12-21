import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { verifyWindowsCli } from "./windows-cli"

const x64 = 0x8664

const arm64 = 0xaa64

test.each([
  { native: x64, server: x64, invalid: undefined },
  { native: undefined, server: x64, invalid: "opencode-native.exe" },
  { native: arm64, server: x64, invalid: "opencode-native.exe" },
  { native: x64, server: undefined, invalid: "opencode-cli.exe" },
  { native: x64, server: arm64, invalid: "opencode-cli.exe" },
])("Windows x64 installer requires both CLI executables (native $native, server $server)", async (input) => {
  const resources = await mkdtemp(path.join(tmpdir(), "windows-cli-"))

  try {
    if (input.native) await Bun.write(path.join(resources, "opencode-native.exe"), pe(input.native))

    if (input.server) await Bun.write(path.join(resources, "opencode-cli.exe"), pe(input.server))
    const check = verifyWindowsCli(resources)

    if (input.invalid) await expect(check).rejects.toThrow(input.invalid)
    else await expect(check).resolves.toBeUndefined()
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})

function pe(machine: number) {
  const bytes = Buffer.alloc(128)
  bytes.write("MZ")
  bytes.writeUInt32LE(64, 0x3c)
  bytes.write("PE", 64)
  bytes.writeUInt16LE(machine, 68)

  return bytes
}

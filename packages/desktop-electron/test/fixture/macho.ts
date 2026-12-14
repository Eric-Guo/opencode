// Electron 44.9.1's arm64 main executable, shared by every app on that version.
export const STOCK = Buffer.from("4c4c447a55553144a1216e56c3462d63", "hex")

// A thin 64-bit executable: the header, an LC_BUILD_VERSION and the LC_UUID.
export function machOExecutable() {
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(process.arch === "arm64" ? 0x0100000c : 0x01000007, 4)
  header.writeUInt32LE(2, 12)
  header.writeUInt32LE(2, 16)
  header.writeUInt32LE(48, 20)
  const build = Buffer.alloc(24, 0xab)
  build.writeUInt32LE(0x32, 0)
  build.writeUInt32LE(24, 4)
  const uuid = Buffer.alloc(24)
  uuid.writeUInt32LE(0x1b, 0)
  uuid.writeUInt32LE(24, 4)
  STOCK.copy(uuid, 8)

  return Buffer.concat([header, build, uuid, Buffer.from("code")])
}

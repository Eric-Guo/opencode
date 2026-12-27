// Rust embeds these strings in several crates. Keep Cargo's inputs stable and
// fill the fixed-width fields only in the macOS distribution copies before signing.
import { readFileSync, writeFileSync } from "node:fs"

export const versionSlot = "0.0.0-dev-987654321098"
export const commitSlot = "sigma-native-commit-0123456789abcdef0123"

export function stamp(file, version, commit) {
  const bytes = readFileSync(file)
  const replace = (slot, value) => {
    if (Buffer.byteLength(value) !== slot.length) throw Error("Unexpected SigmaAgents stamp width")
    let offset = bytes.indexOf(slot)
    if (offset < 0) throw Error(`Missing ${slot} in ${file}`)
    while (offset >= 0) {
      bytes.write(value, offset)
      offset = bytes.indexOf(slot, offset + slot.length)
    }
  }
  replace(versionSlot, version)
  if (commit) replace(commitSlot, commit)
  writeFileSync(file, bytes)
}

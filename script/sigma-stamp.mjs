// Rust embeds these strings in several crates. Keep Cargo's inputs stable and
// fill the fixed-width fields only in the distribution copies before signing.
import { readFileSync, writeFileSync } from "node:fs"

export const versionSlot = "0.0.0-dev-987654321098"
export const commitSlot = "sigma-native-commit-0123456789abcdef0123"

// Rune packs the final digits into a u16 Windows version field. Both a
// timestamp and its placeholder overflow to zero. Compile other formats as-is.
export function canStamp(version) {
  return /^0\.0\.0-dev-[1-9]\d{11}$/.test(version)
}

export function stamp(file, version, commit) {
  const bytes = readFileSync(file)
  const replace = (slot, value) => {
    const field = Buffer.from(slot)
    const replacement = Buffer.from(value)
    if (replacement.length !== field.length) throw Error("Unexpected SigmaAgents stamp width")
    let offset = bytes.indexOf(field)
    if (offset < 0) throw Error(`Missing ${slot} in ${file}`)
    while (offset >= 0) {
      replacement.copy(bytes, offset)
      offset = bytes.indexOf(field, offset + field.length)
    }
  }
  replace(versionSlot, version)
  if (commit) replace(commitSlot, commit)
  // FileVersion and ProductVersion live in the DLL's UTF-16 version resource.
  if (file.endsWith(".dll")) replace(Buffer.from(versionSlot, "utf16le"), Buffer.from(version, "utf16le"))
  writeFileSync(file, bytes)
}

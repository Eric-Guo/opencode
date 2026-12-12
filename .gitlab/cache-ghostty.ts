import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { $ } from "bun"

// Refresh the archive from the pinned codeload URL when ghostty-web changes.
const lock = Bun.JSONC.parse(await Bun.file("bun.lock").text())
const archive = ".gitlab/ghostty-web.tgz"
const digest = createHash("sha512").update(await Bun.file(archive).bytes()).digest()

if (lock.packages["ghostty-web"][2] !== "sha512-" + digest.toString("base64")) {
  throw new Error("Refresh .gitlab/ghostty-web.tgz from the ghostty-web URL in bun.lock")
}

// Bun 1.4.4 keys remote tarballs by the first 16 bytes of their SHA-512 digest.
const dir = `${process.env.BUN_INSTALL_CACHE_DIR}/@T@sha512-${digest.toString("hex").slice(0, 32)}@@@1`

await mkdir(dir, { recursive: true })
await $`tar -xzf ${archive} --strip-components=1 -C ${dir}`

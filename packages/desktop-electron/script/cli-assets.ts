import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { brotliDecompressSync } from "node:zlib"
import { AppArchive } from "../../cli/src/app-archive"
import { assetTypes, type CliAsset } from "../src/shared/cli-assets"

// The CLI may be copied out of the app and run independently. Leave its archive intact and
// index the compressed entries inside the final executable, regardless of its target format.
export async function indexCliAssets(binary: string, archive: Buffer, renderer: string) {
  const cli = await readFile(binary)
  const start = cli.indexOf(archive)

  if (start < 0) throw new Error("The bundled CLI does not contain the web archive from this build")

  const web = AppArchive.decode(archive)
  const files = new Map<string, CliAsset>()

  for (const name of await readdir(path.join(renderer, "assets"))) {
    // Names become literal electron-builder exclusions. Leave glob characters and subdirectories alone.
    if (!/^[\w.-]+$/.test(name) || !assetTypes.has(path.extname(name))) continue

    const compressed = web[`_assets/${name}`] ?? web[`assets/${name}`]

    if (!compressed) continue

    const bytes = await readFile(path.join(renderer, "assets", name))

    if (!bytes.equals(brotliDecompressSync(compressed))) continue

    files.set(`assets/${name}`, {
      start: start + compressed.byteOffset - archive.byteOffset,
      length: compressed.length,
      size: bytes.length,
    })
  }

  return { sha256: createHash("sha256").update(cli).digest("hex"), files: Object.fromEntries(files) }
}

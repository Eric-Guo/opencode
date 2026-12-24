import { previewRange } from "@opencode/gui-plugins/schemes"
import { createReadStream } from "node:fs"
import path from "node:path"
import { buffer } from "node:stream/consumers"
import { promisify } from "node:util"
import { brotliDecompress } from "node:zlib"
import { assetTypes, readCliAssets, type CliAsset } from "../../shared/cli-assets"
import { sigmaService } from "../../shared/sigma.mjs"

const decompress = promisify(brotliDecompress)

// Use the executable shipped alongside app.asar. A staged or running service may be another version,
// and the first renderer requests arrive before service discovery.
export function cliAssets(main: string, resources: string) {
  const index = readCliAssets(main)

  if (!index) return

  const windows = process.platform === "win32"

  const binary = path.join(
    resources,
    import.meta.env.OPENCODE_SIGMA_MANAGED ? sigmaService(windows) : windows ? "opencode-cli.exe" : "opencode-cli",
  )

  return (file: string, request: Request) => {
    const type = assetTypes.get(path.extname(file))
    const asset = index.files[file]

    if (type && asset) return serveAsset(binary, asset, type, request)
  }
}

async function serveAsset(binary: string, asset: CliAsset, type: string, request: Request) {
  const slice = previewRange(request.headers.get("range"), asset.size)

  const headers = new Headers({
    "Content-Type": type,
    "Content-Length": String(slice.length),
    "Accept-Ranges": "bytes",
  })

  if (slice.content) headers.set("Content-Range", slice.content)

  if (request.method === "HEAD" || slice.status === 416) return new Response(null, { status: slice.status, headers })

  const stream = createReadStream(binary, {
    start: asset.start,
    end: asset.start + asset.length - 1,
    signal: request.signal,
  })

  const body = await decompress(await buffer(stream), { maxOutputLength: asset.size })
  const start = slice.range ? Number(slice.range.slice(6).split("-")[0]) : 0

  return new Response(body.subarray(start, start + slice.length), { status: slice.status, headers })
}

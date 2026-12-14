import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { brotliCompressSync } from "node:zlib"
import { AppArchive } from "../../../../cli/src/app-archive"
import { indexCliAssets } from "../../../script/cli-assets"
import { cliAssets } from "./cli-assets"

test("only identical renderer binaries can be served from the bundled CLI", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "desktop-cli-assets-"))
  const binary = path.join(root, process.platform === "win32" ? "opencode-cli.exe" : "opencode-cli")
  const renderer = path.join(root, "renderer")
  const main = path.join(root, "main")

  const archive = AppArchive.encode([
    ["index.html", brotliCompressSync("web shell")],
    ["_assets/document.wasm", brotliCompressSync("document")],
    ["assets/regular.ttf", brotliCompressSync("typeface")],
    ["_assets/changed.otf", brotliCompressSync("old")],
    ["_assets/entry.js", brotliCompressSync("script")],
  ])

  try {
    await Bun.write(binary, Buffer.concat([Buffer.from("executable"), archive, Buffer.from("signature")]))

    for (const [name, value] of [
      ["document.wasm", "document"],
      ["regular.ttf", "typeface"],
      ["changed.otf", "new"],
      ["local.woff2", "desktop only"],
      ["entry.js", "script"],
    ])
      await Bun.write(path.join(renderer, "assets", name), value)

    expect(cliAssets(main, root)).toBeUndefined()
    const index = await indexCliAssets(binary, archive, renderer)
    expect(Object.keys(index.files).sort()).toEqual(["assets/document.wasm", "assets/regular.ttf"])
    await Bun.write(path.join(main, "cli-assets.json"), JSON.stringify(index))
    const serve = cliAssets(main, root)

    for (const [name, type, expected] of [
      ["document.wasm", "application/wasm", "document"],
      ["regular.ttf", "font/ttf", "typeface"],
    ]) {
      const file = `assets/${name}`
      const url = `oc://renderer/${file}`
      const response = await serve?.(file, new Request(url))
      expect(response?.headers.get("Content-Type")).toBe(type)
      expect(await response?.text()).toBe(expected)

      const partial = await serve?.(file, new Request(url, { headers: { Range: "bytes=2-5" } }))
      expect(partial?.status).toBe(206)
      expect(partial?.headers.get("Content-Range")).toBe("bytes 2-5/8")
      expect(await partial?.text()).toBe(expected.slice(2, 6))
    }

    expect(serve?.("assets/changed.otf", new Request("oc://renderer/assets/changed.otf"))).toBeUndefined()
    await expect(indexCliAssets(binary, AppArchive.encode([]), renderer)).rejects.toThrow("web archive")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

import { Schema } from "effect"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

export const assetTypes = new Map([
  [".otf", "font/otf"],
  [".ttf", "font/ttf"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".wasm", "application/wasm"],
])

const asset = Schema.Struct({ start: Schema.Number, length: Schema.Number, size: Schema.Number })

export type CliAsset = typeof asset.Type

const manifest = Schema.fromJsonString(
  Schema.Struct({
    sha256: Schema.String,
    version: Schema.optional(Schema.String),
    files: Schema.Record(Schema.String, asset),
  }),
)

export function readCliAssets(main: string) {
  const file = path.join(main, "cli-assets.json")

  if (!existsSync(file)) return

  return Schema.decodeUnknownSync(manifest)(readFileSync(file, "utf8"))
}

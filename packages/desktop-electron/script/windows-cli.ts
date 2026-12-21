import path from "node:path"
import { NativeArch } from "../../../script/native-arch"
import { readCliAssets } from "../src/shared/cli-assets"
import { resolveChannel } from "./utils"

// Vite clears out/main on each build. Keep the CLI outside app.asar and copy it into resources at pack time.
export function windowsCliDir() {
  return path.resolve("out/main/windows-cli", resolveChannel())
}

export function windowsServer() {
  return path.resolve(resolveChannel() === "dev" ? "resources" : windowsCliDir(), "opencode-cli.exe")
}

export async function verifyWindowsCli(resources: string, server = path.join(resources, "opencode-cli.exe")) {
  for (const file of [path.join(resources, "opencode-native.exe"), server]) {
    if ((await Bun.file(file).slice(0, 2).text()) !== "MZ") throw new Error(`Expected a Windows executable at ${file}`)
    await NativeArch.verify(file, "x64")
  }
}

// The preview version is generated during build, potentially minutes before pack.
export async function serverVersion(server: string) {
  const index = readCliAssets(path.resolve("out/main"))

  if (
    !index?.version ||
    index.sha256 !== new Bun.CryptoHasher("sha256").update(await Bun.file(server).bytes()).digest("hex")
  )
    throw new Error(
      "Missing or stale Windows server version. Run OPENCODE_TARGET=windows-x64 bun run build before pack.",
    )

  return index.version
}

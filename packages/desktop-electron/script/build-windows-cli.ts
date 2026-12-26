import { $ } from "bun"
import { copyFile, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { parseCliVersion } from "../src/main/service/cli-version"
import { buildCliToResources, getCurrentCli, resolveChannel } from "./utils"
import { serverVersion, verifyWindowsCli, windowsCliDir, windowsServer } from "./windows-cli"

process.chdir(path.resolve(import.meta.dir, ".."))

const cli = getCurrentCli()

if (cli.target !== "windows-x64") throw new Error("Run OPENCODE_TARGET=windows-x64 bun run build:windows-cli")

if (process.env.OPENCODE_CLI_DIST) process.exit(0)

const root = path.resolve("../cli-rs")

const output = windowsCliDir()

const server = windowsServer()

const native = path.join(output, "opencode-native.exe")

await rm(output, { recursive: true, force: true })

await mkdir(output, { recursive: true })

// Dev already built the server for the renderer asset index. Other channels need it here.
const version = resolveChannel() === "dev" ? await serverVersion(server) : await buildCliToResources(server)

if (process.env.OPENCODE_DESKTOP_CLI === "node") process.exit(0)

const prebuilt = process.env.OPENCODE_DESKTOP_NATIVE_CLI

const cross = process.platform !== "win32"

const target = cli.rustTarget

const env = {
  ...process.env,
  OPENCODE_VERSION: version,
  ...(!prebuilt && {
    OPENCODE_NATIVE_COMMIT: process.env.OPENCODE_NATIVE_COMMIT || (await $`git -C ../.. rev-parse HEAD`.text()).trim(),
  }),
  CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS:
    process.env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS ?? "-C target-feature=+crt-static",
}

if (!prebuilt) {
  if (cross) await crossCompile()
  else await $`bun run cargo build --locked --release --bin opencode-native`.cwd(root).env(env)
}

const source =
  prebuilt ??
  path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target", cross ? target : "", "release", "opencode-native.exe")

if (cross && !prebuilt) {
  if (!Buffer.from(await Bun.file(source).arrayBuffer()).includes(version))
    throw new Error("Native CLI does not contain the bundled server version")
} else {
  const runner = cross ? ["wine"] : []

  for (const file of [server, source]) {
    if (parseCliVersion((await $`${[...runner, file]} --version`.text()).trim()) !== version)
      throw new Error(`Expected ${file} to report version ${version}`)
  }
}

await copyFile(source, native)

await verifyWindowsCli(output, server)

console.log(`Built native CLI and Node server ${version}`)

async function crossCompile() {
  if (!Bun.which("cargo-xwin"))
    throw new Error("Install cargo-xwin or set OPENCODE_DESKTOP_NATIVE_CLI to a prebuilt Windows x64 CLI.")
  const lib = (await $`bun script/opentui-native.ts --target ${target}`.cwd(root).text()).trim()
  // Homebrew's cargo may precede rustup on PATH. Use the workspace toolchain and its bundled rust-lld.
  const rustc = (await $`rustup which rustc`.cwd(root).text()).trim()
  const libdir = (await $`${rustc} --print target-libdir`.cwd(root).text()).trim()
  const bin = path.dirname(rustc)
  const llvm = process.env.HOMEBREW_PREFIX ?? (process.arch === "arm64" ? "/opt/homebrew" : "/usr/local")
  const search = [bin, path.resolve(libdir, "../bin"), path.join(llvm, "opt/llvm/bin"), process.env.PATH]
  await $`cargo xwin build --locked --release --bin opencode-native --target ${target}`.cwd(root).env({
    ...env,
    PATH: search.join(path.delimiter),
    OPENTUI_LIB_DIR: lib,
    CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER: "rust-lld",
  })
}

import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cliChannel } from "../src/main/service/cli-version.ts"

const CLI_VERSION = "dev"

export type Channel = "dev" | "beta" | "prod"

export function resolveChannel(raw = process.env.OPENCODE_CHANNEL): Channel {
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw

  if (raw === "latest") return "prod"

  return "dev"
}

export const CLI_BINARIES: Array<{ rustTarget: string; target: string; package: string; os: string; cpu: string }> = [
  {
    rustTarget: "aarch64-apple-darwin",
    target: "darwin-arm64",
    package: "@opencode/cli-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
  },
  {
    rustTarget: "x86_64-apple-darwin",
    target: "darwin-x64",
    package: "@opencode/cli-darwin-x64-baseline",
    os: "darwin",
    cpu: "x64",
  },
  {
    rustTarget: "aarch64-pc-windows-msvc",
    target: "windows-arm64",
    package: "@opencode/cli-windows-arm64",
    os: "win32",
    cpu: "arm64",
  },
  {
    rustTarget: "x86_64-pc-windows-msvc",
    target: "windows-x64",
    package: "@opencode/cli-windows-x64-baseline",
    os: "win32",
    cpu: "x64",
  },
  {
    rustTarget: "x86_64-unknown-linux-gnu",
    target: "linux-x64",
    package: "@opencode/cli-linux-x64-baseline",
    os: "linux",
    cpu: "x64",
  },
  {
    rustTarget: "aarch64-unknown-linux-gnu",
    target: "linux-arm64",
    package: "@opencode/cli-linux-arm64",
    os: "linux",
    cpu: "arm64",
  },
]

export const RUST_TARGET = process.env.RUST_TARGET

function nativeTarget() {
  const { platform, arch } = process

  if (platform === "darwin") return arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"

  if (platform === "win32") return arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"

  if (platform === "linux") return arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu"
  throw new Error(`Unsupported platform: ${platform}/${arch}`)
}

export function getCurrentCli(
  target = process.env.OPENCODE_TARGET ?? process.env.OPENCODE_CLI_TARGET ?? process.env.RUST_TARGET ?? nativeTarget(),
) {
  const binaryConfig = CLI_BINARIES.find((item) => item.rustTarget === target || item.target === target)

  if (!binaryConfig) throw new Error(`CLI configuration not available for target '${target}'`)

  return binaryConfig
}

export function nodePtyPackage(target?: string) {
  const cli = getCurrentCli(target)

  return `@lydell/node-pty-${cli.os}-${cli.cpu}`
}

export function getCliResourcePath(cli = getCurrentCli()) {
  return cli.os === "win32" ? "resources/opencode-cli.exe" : "resources/opencode-cli"
}

export async function downloadCliToResources(version = CLI_VERSION, dest = getCliResourcePath()) {
  const { $ } = await import("bun")

  const cli = getCurrentCli()
  const directory = await mkdtemp(join(tmpdir(), "opencode-cli-"))

  try {
    await $`bun install --no-save --cwd ${directory} ${`${cli.package}@${version}`} ${`--os=${cli.os}`} ${`--cpu=${cli.cpu}`}`
    await copyCliToResources(
      join(directory, "node_modules", cli.package, "bin", cli.os === "win32" ? "opencode.exe" : "opencode"),
      dest,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }

  console.log(`Copied ${cli.package}@${version} to ${dest}`)
}

export async function copyBuiltCliToResources(root: string, dest = windowsify("resources/opencode-cli")) {
  const cli = getCurrentCli()
  const directory = cli.package.replace("@opencode/", "")
  await copyCliToResources(join(root, directory, "bin", cli.os === "win32" ? "opencode.exe" : "opencode"), dest)
}

async function copyCliToResources(source: string, dest: string) {
  await copyFile(source, dest)
  await prepareCli(dest)
}

export async function buildCliToResources(dest?: string, stateHome?: string) {
  const { $ } = await import("bun")

  const directory = await mkdtemp(join(tmpdir(), "opencode-cli-"))
  const cli = getCurrentCli()
  const resource = dest ?? getCliResourcePath(cli)

  if (!dest) await rm(cli.os === "win32" ? "resources/opencode-cli" : "resources/opencode-cli.exe", { force: true })

  try {
    const { buildTypeScriptAppArchive } = await import("../../cli/script/typescript-app")
    const channel = resolveChannel()
    const archive = join(directory, "app-archive.bin")

    const version =
      process.env.OPENCODE_VERSION ?? (await Bun.file(join(import.meta.dirname, "../package.json")).json()).version

    await Bun.write(archive, await buildTypeScriptAppArchive(channel, version))

    // Host dependencies are already installed. Cross-builds also need the target binaries.
    const flags =
      process.argv.includes("--skip-install") || (cli.os === process.platform && cli.cpu === process.arch)
        ? ["--skip-install"]
        : []

    await $`bun ${join(import.meta.dirname, "../../cli/script/build-node.ts")} --outdir=${directory} ${flags}`.env({
      ...process.env,
      OPENCODE_APP_ARCHIVE: archive,
      // ServiceConfig already maps dev to service-eric_dev.json. Keep the CLI's dev feature defaults.
      OPENCODE_CHANNEL: cliChannel(channel),
      OPENCODE_VERSION: channel === "dev" ? process.env.OPENCODE_VERSION : version,
      OPENCODE_TARGET: cli.target,
    })

    if (stateHome && (await Bun.file(resource).exists())) {
      const child = Bun.spawn([resource, "service", "stop"], {
        env: { ...process.env, XDG_STATE_HOME: stateHome },
        stdout: "inherit",
        stderr: "inherit",
      })

      const exitCode = await child.exited

      if (exitCode !== 0) throw new Error(`Failed to stop development service: ${exitCode}`)
    }

    const output = join(directory, `cli-node-${cli.target}`)
    await copyCliToResources(
      join(output, "bin", cli.os === "win32" ? "opencode2-node.exe" : "opencode2-node"),
      resource,
    )
    console.log(`Built Node ${cli.target} CLI at ${resource}`)
    const pkg: { version: string } = await Bun.file(join(output, "package.json")).json()

    return pkg.version
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function prepareCli(dest: string) {
  const { $ } = await import("bun")

  if (process.platform !== "win32") await chmod(dest, 0o755)

  if (process.platform === "win32" && process.env.GITHUB_ACTIONS === "true") {
    await $`pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File ../../script/sign-windows.ps1 ${dest}`
  }

  if (process.platform === "darwin" && getCurrentCli().os === "darwin") await $`codesign --force --sign - ${dest}`
}

export function windowsify(path: string) {
  if (path.endsWith(".exe")) return path

  return `${path}${process.platform === "win32" ? ".exe" : ""}`
}

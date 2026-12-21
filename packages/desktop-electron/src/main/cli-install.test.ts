import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"

import { cliInvocation, cliInstallPath } from "./cli-install"
import { stageWindowsNative } from "./service/cli-stages"

// Exercise the macOS /usr/bin/env invocation.
test.skipIf(process.platform !== "darwin").each([
  { channel: "dev", serverChannel: "dev" },
  { channel: "beta", serverChannel: "beta" },
  { channel: "prod", serverChannel: "latest" },
] as const)("the native CLI pins the $channel channel and staged server", ({ channel, serverChannel }) => {
  const server = cliInstallPath("/Users/test/Library/Application Support/SigmaAgents", "2.5.3-arm64")

  const result = Bun.spawnSync(
    [
      ...cliInvocation(server, { path: process.execPath, channel }).command,
      "-e",
      "console.log(JSON.stringify([process.env.OPENCODE_CHANNEL, process.env.OPENCODE_TS_BIN, ...process.argv.slice(1)]))",
      "service",
      "status",
    ],
    { env: { ...process.env, OPENCODE_CHANNEL: "other", OPENCODE_TS_BIN: "/other/opencode" } },
  )

  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual([serverChannel, server, "service", "status"])
})

test.each([
  { channel: "dev", stage: "2.5.3-x64", serverChannel: "dev" },
  { channel: "beta", stage: "2.5.3-x64-beta", serverChannel: "beta" },
  { channel: "prod", stage: "2.5.3-x64-prod", serverChannel: "latest" },
] as const)("Windows $channel launches both executables outside the installation directory", async (input) => {
  const root = mkdtempSync(path.join(tmpdir(), "desktop cli "))

  try {
    const source = path.join(root, "resources", "opencode-native.exe")
    const server = path.join(root, "cli", `opencode2-v${input.stage}.exe`)
    await Bun.write(source, "native")

    const native = await Effect.runPromise(
      stageWindowsNative(source, server).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
    )

    rmSync(path.dirname(source), { recursive: true })
    expect(await Bun.file(native).text()).toBe("native")
    expect(cliInvocation(server, { path: native, channel: input.channel }, "win32")).toEqual({
      command: [path.join(root, "cli", `opencode2-v${input.stage}-native.exe`)],
      env: { OPENCODE_CHANNEL: input.serverChannel, OPENCODE_TS_BIN: server },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("stages the Windows CLI under the desktop application version", () => {
  expect(cliInstallPath("C:\\Users\\zhangxiaohui\\AppData\\Roaming\\ai.opencode.desktop", "1.18.10", "win32")).toBe(
    "C:\\Users\\zhangxiaohui\\AppData\\Roaming\\ai.opencode.desktop\\cli\\opencode2-v1.18.10.exe",
  )
})

test("sanitizes prerelease versions used as CLI filenames", () => {
  expect(cliInstallPath("/state", "1.18.10+dev/build", "linux")).toBe("/state/cli/opencode2-v1.18.10-dev-build")
})

import { expect, test } from "bun:test"

import { cliInvocation, cliInstallPath } from "./cli-install"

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

test("runs the Windows native CLI directly with the staged server path in its environment", () => {
  const server = "C:\\Users\\test user\\AppData\\Roaming\\SigmaAgents\\cli\\opencode2-v2.5.3-x64.exe"
  const native = "C:\\Program Files\\SigmaAgents\\resources\\opencode-native.exe"

  expect(cliInvocation(server, { path: native, channel: "dev" }, "win32")).toEqual({
    command: [native],
    env: { OPENCODE_CHANNEL: "dev", OPENCODE_TS_BIN: server },
  })
})

test("stages the Windows CLI under the desktop application version", () => {
  expect(cliInstallPath("C:\\Users\\zhangxiaohui\\AppData\\Roaming\\ai.opencode.desktop", "1.18.10", "win32")).toBe(
    "C:\\Users\\zhangxiaohui\\AppData\\Roaming\\ai.opencode.desktop\\cli\\opencode2-v1.18.10.exe",
  )
})

test("sanitizes prerelease versions used as CLI filenames", () => {
  expect(cliInstallPath("/state", "1.18.10+dev/build", "linux")).toBe("/state/cli/opencode2-v1.18.10-dev-build")
})

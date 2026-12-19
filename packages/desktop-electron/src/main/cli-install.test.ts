import { expect, test } from "bun:test"

import { cliCommand, cliInstallPath } from "./cli-install"

test.skipIf(process.platform !== "darwin")("the native CLI uses the staged server even with a shell override", () => {
  const server = cliInstallPath("/Users/test/Library/Application Support/SigmaAgents", "2.5.3-arm64")

  const result = Bun.spawnSync(
    [
      ...cliCommand(server, process.execPath),
      "-e",
      "console.log(JSON.stringify([process.env.OPENCODE_CHANNEL, process.env.OPENCODE_TS_BIN, ...process.argv.slice(1)]))",
      "service",
      "status",
    ],
    { env: { ...process.env, OPENCODE_CHANNEL: "latest", OPENCODE_TS_BIN: "/other/opencode" } },
  )

  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual(["dev", server, "service", "status"])
})

test("stages the Windows CLI under the desktop application version", () => {
  expect(cliInstallPath("C:\\Users\\zhangxiaohui\\AppData\\Roaming\\ai.opencode.desktop", "1.18.10", "win32")).toBe(
    "C:\\Users\\zhangxiaohui\\AppData\\Roaming\\ai.opencode.desktop\\cli\\opencode2-v1.18.10.exe",
  )
})

test("sanitizes prerelease versions used as CLI filenames", () => {
  expect(cliInstallPath("/state", "1.18.10+dev/build", "linux")).toBe("/state/cli/opencode2-v1.18.10-dev-build")
})

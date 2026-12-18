// Run from packages/cli-rs. Cargo succeeds even when a platform guard filters out every test.
const suites = [
  {
    name: "service",
    args: ["-p", "opencode-cli", "--test", "service"],
    tests: [
      "start_status_stop_and_restart",
      "invalid_registration_blocks_service_management_without_spawning_or_unlinking",
      "invalid_service_config_is_not_overwritten_while_status_and_stop_still_work",
      "set_stops_the_service_without_ending_terminals",
      "set_remote_true_runs_the_typescript_command",
      "pair_remote_enables_remote_access_and_waits_for_the_tunnel",
      "pair_prints_links_and_the_ssh_hint",
      "interop_with_a_typescript_service",
    ],
  },
  {
    name: "desktop",
    args: ["-p", "opencode-cli", "--test", "desktop_service"],
    tests: ["desktop_launch_reconnect_handoff_and_quit"],
  },
  {
    name: "ownership",
    args: ["-p", "opencode-service", "--lib", "stop::tests::stops_only_the_registered_windows_owner"],
    tests: ["stop::tests::stops_only_the_registered_windows_owner"],
  },
]

for (const suite of suites) {
  const result = Bun.spawnSync(
    [process.execPath, "run", "cargo", "test", "--locked", ...suite.args, "--", "--color=never"],
    {
      stderr: "inherit",
    },
  )
  const output = result.stdout.toString()
  process.stdout.write(output)
  await Bun.write(`../../reports/windows-cli-rs/${suite.name}.log`, output)
  const lines = output.split(/\r?\n/)
  const missing = suite.tests.filter((test) => !lines.includes(`test ${test} ... ok`))
  if (!result.success || missing.length) {
    console.error(`${suite.name} failed. Missing passes: ${missing.join(", ")}`)
    process.exitCode = 1
  }
}

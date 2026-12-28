# SigmaAgents Rune Dev on macOS

From `packages/desktop`, build and launch the native conversation tabs:

```sh
apps/desktop/scripts/dev.sh --sigma-dev
```

This installs `~/Applications/SigmaAgents Rune Dev.app` and connects it to the running service registered in `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/service-eric_dev.json`. Use the same command after the service restarts to reload its registration. The script runs the client alongside the existing service and keeps its desktop preferences in a separate directory.

The sidebar opens native conversations for 7777, Cybros BI, and PLM Meeting. **New conversation**
selects that tab's agent in the composer when the service advertises it for the current location.

## Retired signed-in experiment

The standalone SigmaAgents Rune WebUI experiment (`sigma-step1`) was retired.
Its source and recovery notes remain at commit `06c9db813520816ed3b231d8422e0e32962d0147`.
Leave the old profile, service data and Keychain items isolated. Use the corresponding
reviewed source and matching whole build for historical recovery. Switching Lite to
ordinary mode only restores its stock sidebar and code cards.

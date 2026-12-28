# Retired SigmaAgents macOS clients

## Standalone debug client

The Mac debug client (`sigma-dev`) and its separate agent rail were retired.
For historical recovery, use the complete 3AB.1a source at
`0716e9e98c92e99a82930261b6ff723178d17d73` with Electron companion
`8b8c54acb2c69da2fd6490dca6ca16920834b3b6`. The six 3AB.1a packages
preserve the previous product. None enabled the debug client.

## Retired signed-in experiment

The standalone SigmaAgents Rune WebUI experiment (`sigma-step1`) was retired.
Its source and recovery notes remain at commit `06c9db813520816ed3b231d8422e0e32962d0147`.
Leave the old profile, service data and Keychain items isolated. Use the corresponding
reviewed source and matching whole build for historical recovery. Switching Lite to
ordinary mode only restores its stock sidebar and code cards.

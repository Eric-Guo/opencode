# C10: prompt client identity

The TypeScript CLI sends `metadata.client` as `opencode-ts` and the native CLI sends
`opencode-native`. P-CLI replaces each side's expected value with `<client>` when comparing
session prompt requests. Raw reports retain the original identities.

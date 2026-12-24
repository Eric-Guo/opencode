interface ImportMetaEnv {
  readonly OPENCODE_SIGMA_QA?: string
  readonly OPENCODE_CHANNEL: string
  readonly OPENCODE_VERSION?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

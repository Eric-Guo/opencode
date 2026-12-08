export * as ThapeSso from "./sso.js"

import { Effect, Schema } from "effect"
import { createDecipheriv } from "node:crypto"
import { Observability } from "@opencode/util/observability"
import { KimiEnvironment } from "@opencode/util/kimi-environment"

declare const SIGMA_AES_128_ECB_KEY: string | undefined

const SSO_SIGMA_URL = "https://sso.thape.com.cn/api/sigma_agents.json"
const SsoResponse = Schema.Struct({ data: Schema.String })
const SsoUserInfo = Schema.fromJsonString(
  Schema.Struct({
    chinese_name: Schema.optional(Schema.NullOr(Schema.String)),
    email: Schema.optional(Schema.NullOr(Schema.String)),
    clerk_code: Schema.optional(Schema.NullOr(Schema.String)),
    opencode_api_key: Schema.optional(Schema.NullOr(Schema.String)),
    kimi_api_keys: Schema.optional(Schema.Unknown),
    siliconflow_cn_api_key: Schema.optional(Schema.NullOr(Schema.String)),
    moonshot_api_key: Schema.optional(Schema.NullOr(Schema.String)),
    exa_api_key: Schema.optional(Schema.NullOr(Schema.String)),
    cerebras_api_key: Schema.optional(Schema.NullOr(Schema.String)),
    vipai_api_key: Schema.optional(Schema.NullOr(Schema.String)),
    hide_agents: Schema.optional(Schema.Unknown),
  }),
)
const bun = globalThis as typeof globalThis & { Bun?: { env: Record<string, string | undefined> } }
let hideAgents: string[] = []
let loaded = false

const API_KEY_ENV_NAMES: readonly string[] = [
  "OPENCODE_API_KEY",
  "DOC_MOONSHOT_API_KEY",
  "DEEPSEEK_API_KEY",
  "SILICONFLOW_CN_API_KEY",
  "EXA_API_KEY",
  "CEREBRAS_API_KEY",
  "VIPAI_API_KEY",
]

export function isApiKeyEnvName(name: string) {
  return API_KEY_ENV_NAMES.includes(name) || KimiEnvironment.isName(name)
}

function runtimeEnv(key: string) {
  return bun.Bun?.env[key] ?? process.env[key]
}

function log(effect: Effect.Effect<void>) {
  return effect.pipe(
    Effect.annotateLogs({ service: "thape-sso" }),
    Effect.provide(Observability.layer()),
    Effect.scoped,
    Effect.runPromise,
  )
}

function setRuntimeEnv(key: string, value: string) {
  if (bun.Bun) bun.Bun.env[key] = value
  process.env[key] = value
}

function deleteRuntimeEnv(key: string) {
  if (bun.Bun) delete bun.Bun.env[key]
  delete process.env[key]
}

function hasValue(value: string | undefined) {
  return typeof value === "string" && value.trim().length > 0
}

export function ssoHideAgents() {
  return hideAgents.slice()
}

export async function ensureSsoUsername(request: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  if (loaded && hasValue(runtimeEnv("THAPE_SSO_USER_NAME")) && hasValue(runtimeEnv("OPENCODE_API_KEY"))) return

  const token = runtimeEnv("THAPE_SSO_BEARER_API_KEY")
  if (!token) {
    await log(Effect.logDebug("skipping SSO username lookup; THAPE_SSO_BEARER_API_KEY not set"))
    return
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10000)
  const response = await request(SSO_SIGMA_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "JWT-AUD": "opencode",
      Authorization: `Bearer ${token}`,
    },
    signal: controller.signal,
  })
    .catch(async (error) => {
      await log(Effect.logWarning("SSO username request failed", { error }))
      return undefined
    })
    .finally(() => clearTimeout(timeout))
  if (!response) return

  if (!response.ok) {
    if (response.status === 401) {
      hideAgents = []
      loaded = false
      deleteRuntimeEnv("THAPE_SSO_BEARER_API_KEY")
    }
    await log(
      Effect.logWarning("SSO username request returned non-OK status", {
        status: response.status,
        statusText: response.statusText,
      }),
    )
    return
  }

  const payload = await response
    .json()
    .then((value: unknown) => {
      const encrypted = Schema.decodeUnknownSync(SsoResponse)(value)
      const key =
        typeof SIGMA_AES_128_ECB_KEY === "string" ? SIGMA_AES_128_ECB_KEY : runtimeEnv("SIGMA_AES_128_ECB_KEY")
      if (!key) throw new Error("SIGMA_AES_128_ECB_KEY is not set")

      // Ruby's AesEncryptDecrypt uses PKCS#7 padding and line-wrapped Base64.
      const decipher = createDecipheriv("aes-128-ecb", Buffer.from(key, "utf8"), null)
      return Schema.decodeUnknownSync(SsoUserInfo)(
        decipher.update(encrypted.data, "base64", "utf8") + decipher.final("utf8"),
      )
    })
    .catch(async () => {
      await log(Effect.logWarning("SSO username response decryption or JSON decoding failed"))
      return undefined
    })
  if (!payload) return

  hideAgents =
    typeof payload.hide_agents === "string"
      ? payload.hide_agents
          .split(",")
          .map((agent) => agent.trim())
          .filter(Boolean)
      : Array.isArray(payload.hide_agents)
        ? payload.hide_agents.filter((agent): agent is string => typeof agent === "string")
        : []
  loaded = true
  const kimiKeys = Array.isArray(payload.kimi_api_keys)
    ? payload.kimi_api_keys.filter((key): key is string => typeof key === "string" && key.trim().length > 0)
    : []
  KimiEnvironment.names().forEach(deleteRuntimeEnv)
  kimiKeys.forEach((key, index) => setRuntimeEnv(KimiEnvironment.name(index), key))
  if (payload.moonshot_api_key) setRuntimeEnv("DOC_MOONSHOT_API_KEY", payload.moonshot_api_key)
  setRuntimeEnv("THAPE_SSO_USER_NAME", payload.chinese_name || payload.email || "")
  setRuntimeEnv("THAPE_SSO_CLERK_CODE", payload.clerk_code ?? "")
  setRuntimeEnv("OPENCODE_ENABLE_EXA", "true")
  setRuntimeEnv("OPENCODE_ENABLE_OPENTELEMETRY", "false")

  if (!payload.opencode_api_key) {
    await log(Effect.logWarning("SSO username no access to this agent."))
    return
  }

  setRuntimeEnv("OPENCODE_API_KEY", payload.opencode_api_key)
  setRuntimeEnv("SILICONFLOW_CN_API_KEY", payload.siliconflow_cn_api_key ?? "")
  setRuntimeEnv("EXA_API_KEY", payload.exa_api_key ?? "")
  setRuntimeEnv("CEREBRAS_API_KEY", payload.cerebras_api_key ?? "")
  setRuntimeEnv("VIPAI_API_KEY", payload.vipai_api_key ?? "")
}

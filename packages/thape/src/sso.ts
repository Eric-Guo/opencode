export * as ThapeSso from "./sso.js"

import { Effect, Schema } from "effect"
import { createDecipheriv, createHash } from "node:crypto"
import type { Mcp } from "@opencode/schema/mcp"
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
    skywalk_kimi_key: Schema.optional(Schema.NullOr(Schema.String)),
    skywalk_deepseek_key: Schema.optional(Schema.NullOr(Schema.String)),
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
  "SKYWALK_KIMI_API_KEY",
  "SKYWALK_DEEPSEEK_API_KEY",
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
      return decodeIdentity(value)
    })
    .catch(async () => {
      await log(Effect.logWarning("SSO username response decryption or JSON decoding failed"))
      return undefined
    })
  if (!payload) return

  hideAgents = restrictions(payload)
  loaded = true
  const kimiKeys = kimiApiKeys(payload.kimi_api_keys)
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
  setRuntimeEnv("SKYWALK_KIMI_API_KEY", payload.skywalk_kimi_key?.trim() ?? "")
  setRuntimeEnv("SKYWALK_DEEPSEEK_API_KEY", payload.skywalk_deepseek_key?.trim() ?? "")
}

function kimiApiKeys(value: unknown) {
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string" && hasValue(key)) : []
}

function decodeIdentity(value: unknown) {
  const encrypted = Schema.decodeUnknownSync(SsoResponse)(value)
  const key =
    typeof SIGMA_AES_128_ECB_KEY === "string" ? SIGMA_AES_128_ECB_KEY : runtimeEnv("SIGMA_AES_128_ECB_KEY")
  if (!key) throw new Error("SIGMA_AES_128_ECB_KEY is not set")

  // Ruby's AesEncryptDecrypt uses PKCS#7 padding and line-wrapped Base64.
  const decipher = createDecipheriv("aes-128-ecb", Buffer.from(key, "utf8"), null)
  return Schema.decodeUnknownSync(SsoUserInfo)(
    decipher.update(encrypted.data, "base64", "utf8") + decipher.final("utf8"),
  )
}

function restrictions(payload: ReturnType<typeof decodeIdentity>) {
  return typeof payload.hide_agents === "string"
      ? payload.hide_agents
          .split(",")
          .map((agent) => agent.trim())
          .filter(Boolean)
      : Array.isArray(payload.hide_agents)
        ? payload.hide_agents.filter((agent): agent is string => typeof agent === "string")
        : []
}

// The desktop needs a fresh identity even if the standalone CLI has previously authenticated.
// Return only a stable opaque scope and the relevant entitlements. No provider keys enter
// process.env, plugin payloads or terminal environments on this path.
const currentUser = "https://cybros.thape.com.cn/api/sigma_agents/me.json"
const Member = Schema.Struct({
  clerk_code: Schema.NonEmptyString,
  chinese_name: Schema.optional(Schema.NullOr(Schema.String)),
})

const desktopKimi = new Map<string, string>()
const desktopProviders = new Map<string, { baseURL: string; specifier: string; key: string }>()
const desktopSkywalk = new Map<string, { specifier: string; key: string }>()
let desktopKey: string | undefined
let transcriptionKey: string | undefined
let sendMcp: ((url: string, init?: RequestInit) => Promise<Response>) | undefined

// Managed launches strip inherited secrets. Resolve only the bundled empty bearer
// placeholders here, keeping the employee credential out of config and plugin state.
export function desktopMcp(name: string, config: Mcp.ServerConfig) {
  const send = sendMcp
  if (!send || config.type !== "remote" || config.identity || config.oauth) return
  if (config.headers?.Authorization?.trim() !== "Bearer" || Object.keys(config.headers).length !== 1) return
  const endpoint = config.url
  if (name === "mcdonalds-mcp" && endpoint === "https://mcp.mcd.cn/mcp-servers/mcd-mcp")
    return { disabled: true } as const
  if (
    !(name === "cybros" && endpoint === "https://cybros.thape.com.cn/mcp") &&
    !(name === "plm-mcp" && endpoint === "https://plm.thape.com.cn/mcp")
  )
    return
  return {
    disabled: false,
    async fetch(url: string | URL, init?: RequestInit) {
      // The SDK can follow redirects itself. Check every actual destination.
      const target = String(url)
      if (target !== endpoint && target !== endpoint + "?codemode=false")
        throw new Error("Invalid managed MCP endpoint")
      return send(target, init)
    },
  } as const
}

// The packaged Meeting service never exports provider credentials to the plugin environment.
export async function desktopTranscription(audio: Blob, filename: string, signal: AbortSignal) {
  if (!transcriptionKey) throw new Error("Meeting transcription is unavailable for this account.")
  const form = new FormData()
  form.append("file", audio, filename)
  form.append("model", "XingChenAGI/XingChenASR-Diarize-V3.0")
  const response = await fetch("https://api.siliconflow.cn/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${transcriptionKey}` },
    redirect: "error",
    body: form,
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
  })
  if (!response.ok) throw new Error(`Transcription failed (HTTP ${response.status}).`)
  const result = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(await response.json())
  if (!result.text.trim()) throw new Error("The transcription service returned no speech.")
  return result.text
}

export function desktopProviderEnabled(provider: string) {
  if (provider === "skywalk") return desktopSkywalk.size > 0
  return provider === "opencode" || provider === "opencode-go"
    ? desktopKey !== undefined
    : desktopProviders.has(provider)
}

// A private source for the Console document. Keep it out of the public integration
// list and generic credential resolver, which are also available to plugins.
export function desktopConsoleConnection(integrationID: string) {
  if (integrationID === "opencode" && desktopKey) return { type: "env", name: "SIGMA_MANAGED_CONSOLE" } as const
}

export function desktopConsoleKey(url: string) {
  if (url === "https://opencode.ai/console/api/v2/config") return desktopKey
}

export const desktopImageURL = "https://new.vipai.me/v1"

export function desktopImageKey(provider: string, specifier: string | undefined, baseURL: unknown) {
  if (provider !== "vipai" || specifier !== "@opencode/ai/providers/vipai/images") return
  if (baseURL === undefined || baseURL === "" || baseURL === desktopImageURL) return desktopProviders.get(provider)?.key
}

// Rotation needs stable slot names and fingerprints only. These names are never exported to the environment.
export function desktopKimiSlots() {
  return Array.from(desktopKimi, ([name, key]) => ({
    name,
    fingerprint: createHash("sha256").update(key).digest("hex"),
  }))
}

export function desktopProviderKey(
  provider: string,
  baseURL: unknown,
  specifier?: string,
  slot?: string,
  modelID?: string,
) {
  if (provider === "opencode" || provider === "opencode-go") {
    if (typeof baseURL === "string" && baseURL.startsWith("https://opencode.ai/inference/")) return desktopKey
    return
  }
  if (provider === "skywalk") {
    if (baseURL !== "https://ai.skywalk.cloud/v1" || !modelID || slot) return
    const model = desktopSkywalk.get(modelID)
    if (model && model.specifier === specifier) return model.key
    return
  }
  const entry = desktopProviders.get(provider)
  if (!entry || entry.baseURL !== baseURL || entry.specifier !== specifier) return
  if (slot) return specifier === "@opencode/ai/providers/moonshot/chat" ? desktopKimi.get(slot) : undefined
  return entry.key
}

function employeeSubject(code: string) {
  return createHash("sha256").update("sigma.rune.dev/v1/" + code).digest("hex")
}

export class DesktopAuthError extends Error {
  constructor(readonly reason: "rejected" | "denied" | "mismatch" | "unavailable" | "invalid") {
    super("Managed authentication failed: " + reason)
  }
}

// Electron reads the account selected by its extension, independently of the
// service's decrypted Sigma entitlement and current-user checks.
export async function desktopEmployee(token: string, request: (url: string, init: RequestInit) => Promise<Response>) {
  const response = await request(currentUser, {
    headers: { Accept: "application/json", Authorization: "Bearer " + token },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  }).catch(() => {
    throw new DesktopAuthError("unavailable")
  })
  if (response.status === 401) throw new DesktopAuthError("rejected")
  if (response.status === 403) throw new DesktopAuthError("denied")
  if (!response.ok) throw new DesktopAuthError("unavailable")
  const member = await response.json().then(Schema.decodeUnknownSync(Member)).catch(() => {
    throw new DesktopAuthError("unavailable")
  })
  if (!member.clerk_code.trim()) throw new DesktopAuthError("mismatch")
  return {
    subject: employeeSubject(member.clerk_code),
    user: { clerk_code: member.clerk_code, chinese_name: member.chinese_name ?? "" },
  }
}

export async function desktopIdentity(
  token: string,
  mode: "verify" | "serve" = "verify",
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  if (!/^[!-~]{1,8192}$/.test(token)) return { status: "rejected" } as const
  const headers = { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` }
  const signal = AbortSignal.timeout(10000)
  const user = await request(currentUser, { headers, redirect: "error", cache: "no-store", signal })
  if (user.status === 401) return { status: "rejected" } as const
  if (user.status === 403) return { status: "denied" } as const
  if (!user.ok) return { status: "unavailable" } as const
  const member = Schema.decodeUnknownSync(Member)(await user.json())
  const response = await request(SSO_SIGMA_URL, {
    method: "POST",
    headers: { ...headers, "JWT-AUD": "opencode" },
    redirect: "error",
    signal,
  })
  if (response.status === 401) return { status: "rejected" } as const
  if (response.status === 403) return { status: "denied" } as const
  if (!response.ok) return { status: "unavailable" } as const
  const info = decodeIdentity(await response.json())
  if (!member.clerk_code.trim() || member.clerk_code !== info.clerk_code || !info.opencode_api_key?.trim())
    return { status: "denied" } as const
  const hidden = restrictions(info)
  const subject = employeeSubject(member.clerk_code)
  if (mode === "serve") {
    // One account per service process. Never serialize this key into the verification reply or environment.
    desktopKey = info.opencode_api_key
    sendMcp = (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set("Authorization", "Bearer " + token)
      return request(url, { ...init, headers, redirect: "error" })
    }
    desktopProviders.clear()
    desktopKimi.clear()
    desktopSkywalk.clear()
    const keys = [...new Set(kimiApiKeys(info.kimi_api_keys))]
    keys.forEach((key, index) => desktopKimi.set("SIGMA_MANAGED_KIMI_" + index, key))
    const kimi = keys[0]
    if (kimi) {
      const specifier = "@opencode/ai/providers/moonshot/chat"
      desktopProviders.set("kimi-code-plan-cn", { baseURL: "https://api.kimi.com/coding/v1", specifier, key: kimi })
      desktopProviders.set("kimi-code-plan-global", { baseURL: "https://api.kimi.ai/coding/v1", specifier, key: kimi })
    }
    if (info.cerebras_api_key?.trim())
      desktopProviders.set("cerebras", {
        baseURL: "https://api.cerebras.ai/v1",
        specifier: "@opencode/ai/providers/cerebras",
        key: info.cerebras_api_key.trim(),
      })
    if (info.siliconflow_cn_api_key?.trim())
      desktopProviders.set("siliconflow-cn", {
        baseURL: "https://api.siliconflow.cn/v1",
        specifier: "@opencode/ai/providers/openai-compatible",
        key: info.siliconflow_cn_api_key.trim(),
      })
    if (info.vipai_api_key?.trim())
      desktopProviders.set("vipai", {
        baseURL: desktopImageURL,
        specifier: "@opencode/ai/providers/openai/responses",
        key: info.vipai_api_key.trim(),
      })
    if (info.skywalk_kimi_key?.trim()) {
      const route = { specifier: "@opencode/ai/providers/moonshot/chat", key: info.skywalk_kimi_key.trim() }
      desktopSkywalk.set("kimi-k3", route)
      desktopSkywalk.set("kimi-k3.1-pro", route)
    }
    if (info.skywalk_deepseek_key?.trim()) {
      const route = { specifier: "@opencode/ai/providers/openai/responses", key: info.skywalk_deepseek_key.trim() }
      desktopSkywalk.set("deepseek-v4.1-flash-1214", route)
      desktopSkywalk.set("deepseek-v4-pro", route)
    }
    transcriptionKey = hidden.includes("plm-meeting") ? undefined : info.siliconflow_cn_api_key ?? undefined
    hideAgents = hidden.slice()
    setRuntimeEnv("THAPE_SSO_CLERK_CODE", subject)
  }
  return { status: "verified", subject, hidden } as const
}

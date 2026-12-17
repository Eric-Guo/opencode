import { isRpcError } from "@opencode/client/promise"
import { Schema } from "effect"
import { createEffect, on, onCleanup } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerSDK } from "@/runtime/server/client"
import { createOptimisticSetting, notifyServerSettingError } from "@/settings/general/controllers"
import { EXTENSION_LOAD_TIMEOUT_MS } from "@/settings/extension-load-machine"

const rpcID = "thape.transcription"

const Preference = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, provider: Schema.NonEmptyString })),
  defaultModel: Schema.NonEmptyString,
  model: Schema.NullOr(Schema.NonEmptyString),
})

export function createTranscriptionSetting(sdk: ServerSDK) {
  const language = useLanguage()
  const lifetime = new AbortController()
  const empty: Pick<typeof Preference.Type, "models" | "defaultModel"> = { models: [], defaultModel: "" }

  const setting = createOptimisticSetting({
    source: () => sdk,
    initial: "",
    initialMeta: empty,
    load: async (server) => {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(EXTENSION_LOAD_TIMEOUT_MS)])
      const plugins = await server.api.plugin.list(undefined, { signal })

      if (!plugins.data.some((plugin) => plugin.id === "thape-tools" && plugin.state.status === "active"))
        return { value: "", meta: empty }

      // Older Thape installations have the tool but no settings RPC.
      const result = await server.api.rpc.call({ rpcID, method: "get", input: {} }, { signal }).catch((error) => {
        if (isRpcError(error) && (error.type === "rpc.unavailable" || error.type === "rpc.method_not_found")) return
        throw error
      })

      if (!result) return { value: "", meta: empty }
      const data = Schema.decodeUnknownSync(Preference)(result.output)

      return { value: data.model ?? "", meta: { models: data.models, defaultModel: data.defaultModel } }
    },
    write: async (value, server) => {
      await server.api.rpc.call({ rpcID, method: "set", input: { model: value || null } })
    },
    onError: (failure) => notifyServerSettingError(language, failure),
  })

  onCleanup(() => lifetime.abort())
  onCleanup(sdk.event.on("plugin.updated", setting.refresh))
  createEffect(
    on(
      () => sdk.connection.status() === "connected",
      (connected, previous) => {
        if (connected && previous === false) setting.refresh()
      },
    ),
  )

  return {
    available: () => setting.meta().models.length > 0,
    options: setting.meta,
    current: setting.value,
    select: setting.select,
  }
}

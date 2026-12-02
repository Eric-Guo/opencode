import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Credential } from "@opencode/core/credential"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Bus } from "@opencode/core/bus"
import { Form } from "@opencode/core/form"
import { Image } from "@opencode/core/image"
import { Integration } from "@opencode/core/integration"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { WebSearch } from "@opencode/core/websearch"
import { WebSearchTool } from "@opencode/core/tool/plugin/websearch"
import { SearchKimi } from "@opencode/core/plugin/websearch/searchkimi"
import { host, integrationHost, webSearchHost } from "./host"
import { imagePassthrough } from "../lib/image"
import { permissionLayer } from "../lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "../lib/tool"

const webSearchToolNode = makeLocationNode({
  name: "test/websearch-tool-plugin",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const websearch = yield* WebSearch.Service
      yield* registerToolPlugin(WebSearchTool.Plugin, { websearch: webSearchHost(websearch) })
    }),
  ),
  deps: [Tool.node, Permission.node, WebSearch.node, Form.node, Config.node, Flag.node],
})

const layer = Layer.mergeAll(
  AppNodeBuilder.build(
    LayerNode.group([
      Integration.node,
      Credential.node,
      Bus.node,
      Form.node,
      WebSearch.node,
      Tool.node,
      webSearchToolNode,
    ]),
    [
      Config.node.replace(Config.testLayer()),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
      Image.node.replace(imagePassthrough),
    ],
  ),
  FetchHttpClient.layer,
)

const program = Effect.gen(function* () {
  const integrations = yield* Integration.Service
  const websearch = yield* WebSearch.Service
  yield* SearchKimi.Plugin.effect(
    host({ integration: integrationHost(integrations), websearch: webSearchHost(websearch) }),
  )
  yield* websearch.transform((editor) => editor.default.set(WebSearch.ID.make("searchkimi")))

  const registry = yield* Tool.Service
  const result = yield* executeTool(registry, {
    sessionID: Session.ID.make("ses_searchkimi_live"),
    ...toolIdentity,
    call: {
      type: "tool-call",
      id: "call-live",
      name: "websearch",
      input: { query: "Effect TypeScript documentation" },
    },
  })
  if (result.status !== "completed") return yield* Effect.fail(new Error(result.error?.message ?? "Search failed"))
  if (!Array.isArray(result.output) || !result.output.length) return yield* Effect.fail(new Error("No search results"))
  console.log(`Kimi search returned ${result.output.length} results`)
})

await Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(layer)))

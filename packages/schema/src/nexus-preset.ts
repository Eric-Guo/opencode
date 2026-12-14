export * as NexusPreset from "./nexus-preset.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

const Names = Schema.NullOr(Schema.Array(Schema.String))
const Model = Schema.String.check(Schema.isPattern(/^[^\s/]+\/[^\s]+$/))
const Scope = Schema.Literals(["conversation", "workspace", "user", "agent", "speaker"])
const Connection = Schema.Union([
  Schema.Struct({ source: Schema.Literal("nexus"), connection_public_id: Schema.String }),
  Schema.Struct({ source: Schema.Literal("executor"), executor_public_id: Schema.String, server_key: Schema.String }),
])
const Tool = Schema.Union([
  Schema.Struct({ source: Schema.Literal("nexus"), connection_public_id: Schema.String, tool_name: Schema.String }),
  Schema.Struct({
    source: Schema.Literal("executor"),
    executor_public_id: Schema.String,
    server_key: Schema.String,
    tool_name: Schema.String,
  }),
])

export const Configuration = Schema.Struct({
  system_prompt: Schema.NullOr(Schema.String).pipe(optional),
  model: Schema.NullOr(Model).pipe(optional),
  model_mode: Schema.Literals(["default", "follow"]).pipe(optional),
  fallback_models: Schema.NullOr(Schema.Array(Model)).pipe(optional),
  tools: Names.pipe(optional),
  runner_tool_names: Names.pipe(optional),
  mcp: Schema.Struct({ disabled_connections: Schema.Array(Connection), disabled_tools: Schema.Array(Tool) }).pipe(
    optional,
  ),
  prompt_template: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)).pipe(optional),
  approval_mode: Schema.NullOr(Schema.Literals(["bypass", "ask", "rules"])).pipe(optional),
  approval_rules: Schema.NullOr(Schema.Array(Schema.Record(Schema.String, Schema.Json))).pipe(optional),
  compaction_policy: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)).pipe(optional),
  lifecycle_hooks: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)).pipe(optional),
  memory_context_limit: Schema.NullOr(
    Schema.Struct({
      bindings: Schema.Array(
        Schema.Struct({
          name: Scope,
          source: Schema.Struct({ scope: Scope }),
          access: Schema.Literals(["read", "read_write"]),
        }),
      ),
    }),
  ).pipe(optional),
  conversation_reach: Schema.NullOr(Schema.Literals(["workspace", "subtree"])).pipe(optional),
})
export interface Configuration extends Schema.Schema.Type<typeof Configuration> {}

function closed<S extends Schema.Struct<Schema.Struct.Fields>>(schema: S) {
  // All fields are required. Keep extra keys until the property count check runs.
  return Schema.StructWithRest(schema, [Schema.Record(Schema.String, Schema.Unknown)])
    .check(Schema.isMaxProperties(Object.keys(schema.fields).length))
    .pipe(Schema.decodeTo(Schema.toType(schema)))
}

function maxCharacters(maxLength: number) {
  return Schema.isPattern(new RegExp(`^[\\s\\S]{0,${maxLength}}$`, "u"), {
    expected: `a string with at most ${maxLength} characters`,
    toJsonSchema: () => ({ maxLength }),
  })
}

const AuthoredModel = Schema.String.check(maxCharacters(1024), Schema.isPattern(/^\s*[^\s/]+\/[^\s]+\s*$/))
const MCPID = Schema.String.check(
  Schema.isPattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/),
)
const MCPExecutorName = Schema.String.check(Schema.isMinLength(1))
const MCPNexusToolName = Schema.String.check(Schema.isMinLength(1), maxCharacters(128), Schema.isPattern(/^[^\0]+$/))
const AuthoredNexusConnection = Schema.Struct({ source: Schema.Literal("nexus"), connection_public_id: MCPID })
const AuthoredExecutorConnection = Schema.Struct({
  source: Schema.Literal("executor"),
  executor_public_id: MCPID,
  server_key: MCPExecutorName,
})

// Catalogs and discovered ToolChoices can contain identities from before the authoring checks.
const AuthoredConfiguration = Schema.Struct({
  ...Configuration.fields,
  model: Schema.NullOr(AuthoredModel).pipe(optional),
  fallback_models: Schema.NullOr(Schema.Array(AuthoredModel)).pipe(optional),
  mcp: closed(
    Schema.Struct({
      disabled_connections: Schema.Array(
        Schema.Union([closed(AuthoredNexusConnection), closed(AuthoredExecutorConnection)]),
      ).check(Schema.isUnique()),
      disabled_tools: Schema.Array(
        Schema.Union([
          closed(Schema.Struct({ ...AuthoredNexusConnection.fields, tool_name: MCPNexusToolName })),
          closed(Schema.Struct({ ...AuthoredExecutorConnection.fields, tool_name: MCPExecutorName })),
        ]),
      ).check(Schema.isUnique()),
    }),
  ).pipe(optional),
})

export const Authored = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  configuration: AuthoredConfiguration,
})
export interface Authored extends Schema.Schema.Type<typeof Authored> {}

export const Role = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{1,31}$/)),
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
})
export interface Role extends Schema.Schema.Type<typeof Role> {}

export const Entry = Schema.Struct({
  ...Authored.fields,
  configuration: Configuration,
  public_id: Schema.String,
  role: Schema.NullOr(Role),
})
export interface Entry extends Schema.Schema.Type<typeof Entry> {}

export const Catalog = Schema.Struct({
  presets: Schema.Array(Entry),
  main_preset_public_id: Schema.String,
  default_bot_preset_public_id: Schema.String,
})
export interface Catalog extends Schema.Schema.Type<typeof Catalog> {}

export type ProjectImport = {
  imported: Entry[]
  skipped: { path: string; reason: string }[]
  missing: string[]
}

export const ToolChoices = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      kind: Schema.Literals(["kernel", "agent", "runner"]),
      canonical: Schema.String.pipe(optional),
      description: Schema.String.pipe(optional),
    }),
  ),
  mcp_connections: Schema.Array(
    Schema.Struct({
      ref: Connection,
      previous_ref: Connection.pipe(optional),
      name: Schema.String,
      account_label: Schema.NullOr(Schema.String),
      available: Schema.Boolean,
      tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
    }),
  ),
}).annotate({ identifier: "NexusPreset.ToolChoices" })
export interface ToolChoices extends Schema.Schema.Type<typeof ToolChoices> {}

export const Command = Schema.Union([
  Schema.Struct({ action: Schema.Literal("preset.tools") }),
  Schema.Struct({ action: Schema.Literal("preset.list") }),
  Schema.Struct({ action: Schema.Literal("preset.create"), value: Authored }),
  Schema.Struct({ action: Schema.Literal("preset.replace"), id: Schema.String, value: Authored }),
  Schema.Struct({ action: Schema.Literal("preset.duplicate"), id: Schema.String, name: Schema.String }),
  Schema.Struct({
    action: Schema.Literals([
      "preset.read",
      "preset.remove",
      "preset.unpublish",
      "preset.select-main",
      "preset.select-default-bot",
      "preset.export",
    ]),
    id: Schema.String,
  }),
  Schema.Struct({ action: Schema.Literal("preset.publish"), id: Schema.String, role: Role }),
  Schema.Struct({ action: Schema.Literal("preset.import"), value: Authored }),
  Schema.Struct({ action: Schema.Literal("preset.import-project"), names: Schema.Array(Schema.String).pipe(optional) }),
  Schema.Struct({
    action: Schema.Literal("preset.import-document"),
    content: Schema.String,
    format: Schema.Literals(["md", "json"]),
    filename: Schema.String.pipe(optional),
    name: Authored.fields.name.pipe(optional),
  }),
  Schema.Struct({
    action: Schema.Literal("preset.export-document"),
    id: Schema.String,
    format: Schema.Literals(["md", "json"]),
  }),
  Schema.Struct({
    action: Schema.Literal("preset.defaults"),
    main_preset_public_id: Schema.String.pipe(optional),
    default_bot_preset_public_id: Schema.String.pipe(optional),
  }),
])
export type Command = typeof Command.Type

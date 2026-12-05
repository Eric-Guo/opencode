export * as Nexus from "./nexus.js"

import { Schema } from "effect"
import { NonNegativeInt, PositiveInt, optional } from "./schema.js"

export const EnvironmentRoots = Schema.Struct({
  root: Schema.NonEmptyString,
  directories: Schema.Array(Schema.NonEmptyString).pipe(optional),
})
export type EnvironmentRoots = typeof EnvironmentRoots.Type

export const ExecutorStatus = Schema.Struct({
  running: Schema.Boolean,
  in_flight: NonNegativeInt,
  starting: NonNegativeInt,
  startup_limit: PositiveInt,
  claimed: NonNegativeInt,
  swept: NonNegativeInt,
  nudged: NonNegativeInt,
  canceled: NonNegativeInt,
  issue: Schema.NullOr(
    Schema.Struct({
      /** Arbitrary transport or runtime error class name; no credential-bearing error text. */
      type: Schema.String,
      code: Schema.NullOr(Schema.String),
    }),
  ),
}).annotate({ identifier: "Nexus.ExecutorStatus" })
export interface ExecutorStatus extends Schema.Schema.Type<typeof ExecutorStatus> {}

export const FieldOperation = Schema.Union([
  Schema.Struct({ op: Schema.Literal("set"), path: Schema.NonEmptyArray(Schema.String), value: Schema.Json }),
  Schema.Struct({ op: Schema.Literal("unset"), path: Schema.NonEmptyArray(Schema.String) }),
])
export type FieldOperation = typeof FieldOperation.Type

export const Extension = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  configuration_version: Schema.Int,
  configuration_schema: Schema.Json,
  enabled: Schema.Boolean,
  active: Schema.Boolean,
  ready: Schema.Boolean,
  restart_required: Schema.Boolean,
  configuration: Schema.Record(Schema.String, Schema.Json),
  diagnostics: Schema.Array(Schema.String),
  tools: Schema.Array(Schema.String),
  commands: Schema.Array(Schema.String).pipe(optional),
  command_details: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String.pipe(optional),
      input_schema: Schema.Json.pipe(optional),
    }),
  ).pipe(optional),
  agents: Schema.Array(Schema.String).pipe(optional),
  requires: Schema.Array(Schema.String).pipe(optional),
  source: Schema.Json.pipe(optional),
  active_source: Schema.Json.pipe(optional),
  webui: Schema.Struct({ version: Schema.String, entry: Schema.String }).pipe(optional),
})
export interface Extension extends Schema.Schema.Type<typeof Extension> {}

export const ExtensionChange = Schema.Struct({
  id: Schema.String,
  enabled: Schema.Boolean.pipe(optional),
  operations: Schema.Array(FieldOperation).pipe(optional),
})
export interface ExtensionChange extends Schema.Schema.Type<typeof ExtensionChange> {}

export const ConfigurationResult = Schema.Struct({
  saved: Schema.Boolean,
  applied: Schema.Boolean,
  published: Schema.Boolean,
  restart_required: Schema.Boolean,
})
export interface ConfigurationResult extends Schema.Schema.Type<typeof ConfigurationResult> {}

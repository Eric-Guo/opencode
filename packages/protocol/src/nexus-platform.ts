import { Schema } from "effect"

const ID = Schema.NonEmptyString
const JsonObject = Schema.Record(Schema.String, Schema.Json)
const version = { expected_lock_version: Schema.NullOr(Schema.Int) }
const provider = { id: ID }
const providerVersion = { ...provider, ...version }
const model = { ...providerVersion, model: ID }

export const NexusPlatformRequest = Schema.Struct({
  action: Schema.Literal("platform.request"),
  principal: ID,
  path: ID,
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  body: Schema.optional(Schema.Json),
  key: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  timeout: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(120))),
  response: Schema.optional(Schema.Boolean),
})

export const NexusPlatformOperation = Schema.Union([
  Schema.Struct({ action: Schema.Literal("provider.list") }),
  Schema.Struct({ action: Schema.Literal("provider.configuration"), ...provider }),
  Schema.Struct({ action: Schema.Literal("provider.lane"), ...providerVersion, enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("provider.key.install"), ...provider, api_key: ID }),
  Schema.Struct({ action: Schema.Literal("provider.key.remove"), ...provider }),
  Schema.Struct({ action: Schema.Literal("provider.authorization.start"), ...provider }),
  Schema.Struct({ action: Schema.Literal("provider.authorization.clear"), ...provider }),
  Schema.Struct({ action: Schema.Literal("provider.authorization.session"), ...provider, session: ID }),
  Schema.Struct({ action: Schema.Literal("provider.definition.set"), ...providerVersion, definition: JsonObject }),
  Schema.Struct({ action: Schema.Literal("provider.definition.reset"), ...providerVersion }),
  Schema.Struct({ action: Schema.Literal("provider.models.discover"), ...providerVersion }),
  Schema.Struct({ action: Schema.Literal("provider.model.set"), ...model, definition: JsonObject }),
  Schema.Struct({ action: Schema.Literal("provider.model.reset"), ...model }),
  Schema.Struct({ action: Schema.Literal("provider.model.remove"), ...model }),
  Schema.Struct({ action: Schema.Literal("provider.model.visibility"), ...model, visible: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("provider.model.availability"), ...model, available: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("provider.model.test"), ...model }),
  Schema.Struct({ action: Schema.Literal("deployment.get") }),
  Schema.Struct({
    action: Schema.Literal("deployment.release.check"),
    tag: Schema.optional(ID),
    backup: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("deployment.upgrade"),
    key: ID,
    candidate: Schema.Struct({
      release: ID,
      images: Schema.Array(Schema.Struct({ name: Schema.String, reference: Schema.String })),
    }),
    backup: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("deployment.log"), id: ID, cursor: Schema.optional(Schema.String) }),
])

export const NexusPlatformCommand = Schema.Struct({
  action: Schema.Literal("platform.command"),
  principal: ID,
  operation: NexusPlatformOperation,
})

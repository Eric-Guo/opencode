import type { JsonObject, PlatformClient } from "@cybros/agent"
import type { NexusPlatformOperation } from "@opencode/protocol/nexus-platform"

export function platformCommand(client: PlatformClient, operation: typeof NexusPlatformOperation.Type) {
  if (operation.action === "provider.list") return client.modelProviders.list()
  if (operation.action === "deployment.get") return client.deployment.fetch()
  if (operation.action === "deployment.release.check")
    return client.deployment.checkRelease({ tag: operation.tag, backup: operation.backup })
  if (operation.action === "deployment.upgrade")
    return client.deployment.upgrade(
      { candidate: { ...operation.candidate, images: [...operation.candidate.images] }, backup: operation.backup },
      { idempotencyKey: operation.key },
    )
  if (operation.action === "deployment.log") return client.deployment.operation(operation.id).log(operation.cursor)

  const provider = client.modelProviders.provider(operation.id)

  switch (operation.action) {
    case "provider.configuration":
      return provider.configuration()
    case "provider.key.install":
      return provider.installApiKey(operation.api_key)
    case "provider.key.remove":
      return provider.removeApiKey()
    case "provider.authorization.start":
      return provider.authorization.start()
    case "provider.authorization.clear":
      return provider.authorization.clear()
    case "provider.authorization.session":
      return provider.authorization.session(operation.session)
  }

  const version = { expected_lock_version: operation.expected_lock_version }

  // These SDK calls serialize definitions without changing the nested JSON.
  switch (operation.action) {
    case "provider.lane":
      return provider.setEnabled({ ...version, enabled: operation.enabled })
    case "provider.definition.set":
      return provider.setDefinition({ ...version, definition: operation.definition as JsonObject })
    case "provider.definition.reset":
      return provider.resetDefinition(version)
    case "provider.models.discover":
      return provider.discoverModels(version)
  }

  const model = { ...version, model: operation.model }

  switch (operation.action) {
    case "provider.model.set":
      return provider.setModelDefinition({ ...model, definition: operation.definition as JsonObject })
    case "provider.model.reset":
      return provider.resetModelDefinition(model)
    case "provider.model.remove":
      return provider.removeModelDefinition(model)
    case "provider.model.visibility":
      return provider.setModelVisibility({ ...model, visible: operation.visible })
    case "provider.model.availability":
      return provider.setModelAvailability({ ...model, available: operation.available })
    case "provider.model.test":
      return provider.testModel(model)
  }
}

export function platformHeaders(headers: Pick<Headers, "get">) {
  const allowed = ["content-type", "retry-after", "location", "etag"]

  return Object.fromEntries(
    allowed.flatMap((name) => {
      const value = headers.get(name)

      return value === null ? [] : [[name, value]]
    }),
  )
}

export * as KimiKeyRotation from "./kimi-key-rotation.js"

import { Connection } from "@opencode/schema/connection"
import { Integration } from "@opencode/schema/integration"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Hash } from "@opencode/util/hash"
import { Clock, Context, Effect, Layer, Option, Schema, Semaphore } from "effect"
import { isDeepStrictEqual } from "node:util"
import { Bus } from "../bus.js"
import { KV } from "../kv.js"
import { desktopKimiSlots } from "@opencode/thape/sso"
import { KimiEnvironment } from "@opencode/util/kimi-environment"

export const integrationID = Integration.ID.make("kimi-for-coding")
const integrationIDs = [
  integrationID,
  Integration.ID.make("kimi-code-plan-cn"),
  Integration.ID.make("kimi-code-plan-global"),
]

export function supports(id: string) {
  return integrationIDs.some((integrationID) => integrationID === id)
}

export const cooldown = 5 * 60 * 60 * 1000

const Slot = Schema.Struct({
  fingerprint: Schema.String,
  unavailableUntil: Schema.optional(Schema.Number),
})

const RotationState = Schema.Struct({
  version: Schema.optional(Schema.Literal(1)),
  selected: Schema.optional(Schema.String),
  slots: Schema.Record(Schema.String, Slot),
})
type RotationState = typeof RotationState.Type

type RuntimeSlot = {
  readonly name: string
  readonly fingerprint: string
}

export type Failure = {
  readonly previous: Connection.EnvInfo
  readonly promoted?: Connection.EnvInfo
  readonly unavailableUntil: number
  readonly earliestAvailableAt: number
}

type FailureInput = {
  readonly connection: Connection.EnvInfo
  readonly fingerprint: string
}

export interface Interface {
  /** Omit registered names for the private desktop pool. Explicit names only resolve environment keys. */
  readonly connections: (registered?: readonly string[]) => Effect.Effect<Connection.EnvInfo[]>
  /** Marks the exact key used by a failed request unavailable and promotes one eligible backup. */
  readonly fail: (input: FailureInput) => Effect.Effect<Failure | undefined>
  /** Selects an eligible backup without assigning a quota cooldown to the busy key. */
  readonly rotate: (
    input: FailureInput & { readonly excluded: ReadonlySet<string> },
  ) => Effect.Effect<Connection.EnvInfo | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/KimiKeyRotation") {}

const stateKey = "integration:kimi-for-coding:key-rotation"
const managedKey = stateKey + ":desktop"
const decodeState = Schema.decodeUnknownOption(RotationState)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const kv = yield* KV.Service
    const lock = Semaphore.makeUnsafe(1)

    const load = Effect.fnUntraced(function* (key: string) {
      return Option.getOrElse(decodeState(yield* kv.get(key)), () => ({ slots: {} }))
    })

    const save = (key: string, previous: RotationState, next: RotationState) =>
      isDeepStrictEqual(previous, next) ? Effect.void : kv.set(key, next)

    const switched = (previous: string | undefined, promoted: string | undefined) => {
      if (!previous || !promoted || previous === promoted) return Effect.void
      // The legacy and regional integrations share the same environment key pool.
      return Effect.forEach(
        integrationIDs,
        (integrationID) =>
          bus.publish(
            Integration.Event.ConnectionSwitched,
            {
              integrationID,
              previous: connection(previous),
              promoted: connection(promoted),
            },
            { global: true },
          ),
        { discard: true },
      )
    }

    return Service.of({
      connections: Effect.fn("KimiKeyRotation.connections")((registered) =>
        lock.withPermit(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const key = registered ? stateKey : managedKey
            const runtime = registered ? runtimeSlots(registered) : desktopKimiSlots()
            const stored = yield* load(key)
            const reconciled = reconcile(stored, runtime)
            const promoted = select(reconciled, runtime, now)
            yield* save(key, stored, promoted.state)
            yield* switched(reconciled.selected, promoted.state.selected)
            return runtime
              .toSorted(
                (a, b) => Number(b.name === promoted.state.selected) - Number(a.name === promoted.state.selected),
              )
              .map((slot) => connection(slot.name))
          }),
        ),
      ),
      rotate: Effect.fn("KimiKeyRotation.rotate")((input) =>
        lock.withPermit(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const { key, runtime } = pool(input.connection)
            const stored = yield* load(key)
            const reconciled = reconcile(stored, runtime)
            const failed = runtime.find((slot) => slot.name === input.connection.name)
            if (!failed || failed.fingerprint !== input.fingerprint) {
              yield* save(key, stored, reconciled)
              return undefined
            }
            const candidates = runtime.filter(
              (slot) =>
                slot.name !== failed.name &&
                !input.excluded.has(slot.fingerprint) &&
                eligible(reconciled.slots[slot.name], now),
            )
            const backup = candidates.find((slot) => slot.name === reconciled.selected) ?? candidates[0]
            const next = backup ? { ...reconciled, selected: backup.name } : reconciled
            yield* save(key, stored, next)
            yield* switched(reconciled.selected, next.selected)
            return backup ? connection(backup.name) : undefined
          }),
        ),
      ),
      fail: Effect.fn("KimiKeyRotation.fail")((input) =>
        lock.withPermit(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const { key, runtime } = pool(input.connection)
            const stored = yield* load(key)
            const reconciled = reconcile(stored, runtime)
            if (runtime.length < 2) {
              yield* save(key, stored, reconciled)
              return undefined
            }
            const failed = runtime.find((slot) => slot.name === input.connection.name)
            if (!failed || failed.fingerprint !== input.fingerprint) {
              yield* save(key, stored, reconciled)
              return undefined
            }

            const existing = reconciled.slots[failed.name]
            const unavailableUntil =
              existing?.unavailableUntil !== undefined && existing.unavailableUntil > now
                ? existing.unavailableUntil
                : now + cooldown
            const unavailable = {
              ...reconciled,
              slots: {
                ...reconciled.slots,
                [failed.name]: { fingerprint: failed.fingerprint, unavailableUntil },
              },
            }
            const promoted = select(unavailable, runtime, now)
            yield* save(key, stored, promoted.state)
            yield* switched(reconciled.selected, promoted.state.selected)

            const selected = promoted.state.selected
            const backup =
              selected && selected !== failed.name && eligible(promoted.state.slots[selected], now)
                ? connection(selected)
                : undefined
            return {
              previous: connection(failed.name),
              ...(backup ? { promoted: backup } : {}),
              unavailableUntil,
              earliestAvailableAt: Math.min(
                ...runtime.map((slot) => promoted.state.slots[slot.name]?.unavailableUntil ?? now),
              ),
            }
          }),
        ),
      ),
    })
  }),
)

function pool(connection: Connection.EnvInfo) {
  return KimiEnvironment.isName(connection.name)
    ? { key: stateKey, runtime: runtimeSlots(KimiEnvironment.names()) }
    : { key: managedKey, runtime: desktopKimiSlots() }
}

function runtimeSlots(registered: readonly string[]) {
  const configured = KimiEnvironment.names().flatMap((name) => {
    if (!registered.includes(name)) return []
    const value = process.env[name]
    if (!value?.trim()) return []
    return [{ name, fingerprint: Hash.sha256(value) } satisfies RuntimeSlot]
  })
  const seen = new Set<string>()
  return configured.filter((slot) => {
    if (seen.has(slot.fingerprint)) return false
    seen.add(slot.fingerprint)
    return true
  })
}

function reconcile(state: RotationState, runtime: readonly RuntimeSlot[]): RotationState {
  const selected =
    state.selected && runtime.some((slot) => slot.name === state.selected) ? state.selected : runtime[0]?.name
  return {
    version: 1,
    ...(selected ? { selected } : {}),
    slots: Object.fromEntries(
      runtime.map((slot) => {
        // Legacy cooldowns include concurrency failures with no recorded cause, so discard them once.
        const stored = state.version === 1 ? state.slots[slot.name] : undefined
        return [slot.name, stored?.fingerprint === slot.fingerprint ? stored : { fingerprint: slot.fingerprint }]
      }),
    ),
  }
}

function select(state: RotationState, runtime: readonly RuntimeSlot[], now: number) {
  const selected = state.selected
  if (!selected || eligible(state.slots[selected], now)) return { state }
  const promoted = runtime.find((slot) => slot.name !== selected && eligible(state.slots[slot.name], now))
  if (!promoted) return { state }
  return { state: { ...state, selected: promoted.name } }
}

function eligible(slot: typeof Slot.Type | undefined, now: number) {
  return slot !== undefined && (slot.unavailableUntil === undefined || slot.unavailableUntil <= now)
}

function connection(name: string): Connection.EnvInfo {
  return { type: "env", name }
}

export const node = makeGlobalNode({ service: Service, layer, deps: [KV.node, Bus.node] })

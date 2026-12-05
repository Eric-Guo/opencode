import {
  APIError,
  NotFound,
  type Client,
  type Conversation,
  type ExternalTrigger,
  type IngestTrigger,
  type OutboxMessage,
} from "@cybros/agent"
import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import { changeDocument, StoreDocument } from "./document"
import { memoryContext } from "./speakers"
import { isPersonalDesk, personalBot, personalDeskSurface } from "./personal-desk"
import { telegramTextLimit } from "./telegram-api"

export { personalDeskSurface } from "./personal-desk"

export const channelsNamespace = "rho.channels"
export const channelsKey = "state"
export const acceptModes = ["off", "observe", "auto"]
export const purposes = ["acknowledgement", "answer", "attention", "result"]
export const subscriptionModes = ["active", "context_only"]
export const doesModes = ["act", "check_in"]
export const actorKinds = ["human", "bot", "system"]
export const sourceKeyPattern = /^[a-z0-9][a-z0-9:._-]{0,63}$/
export const hhMmPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
export const maxObservations = 50

export class ChannelsError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
  }
}

const SourceEntry = Schema.Struct({
  source_key: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  enabled: Schema.Boolean,
  target: Schema.String,
  accept_mode: Schema.String,
  allowed_senders: Schema.Array(Schema.String),
  allowed_bots: Schema.Array(Schema.String),
  updated_at: Schema.optional(Schema.String),
})
export type ChannelSource = typeof SourceEntry.Type

const EventRule = Schema.Struct({
  public_id: Schema.String,
  name: Schema.String,
  source_key: Schema.String,
  pattern: Schema.optional(Schema.String),
  instructions: Schema.String,
  does: Schema.String,
  enabled: Schema.Boolean,
  created_at: Schema.String,
  updated_at: Schema.String,
})
export type EventRule = typeof EventRule.Type

const Observation = Schema.Struct({
  public_id: Schema.String,
  source_key: Schema.String,
  external_id: Schema.String,
  thread_key: Schema.String,
  decision: Schema.String,
  matched_rules: Schema.Array(Schema.String),
  preview: Schema.String,
  observed_at: Schema.String,
})
export type Observation = typeof Observation.Type

const RecentTrigger = Schema.Struct({
  workspace_public_id: Schema.optional(Schema.String),
  source_key: Schema.String,
  thread_key: Schema.NullOr(Schema.String),
  external_id: Schema.String,
  trigger_public_id: Schema.String,
})

const AttentionPolicy = Schema.Struct({
  quiet_hours: Schema.Struct({
    enabled: Schema.Boolean,
    start: Schema.String,
    end: Schema.String,
    time_zone: Schema.String,
  }),
  daily_proactive_limit: Schema.Int,
})
export type AttentionPolicy = typeof AttentionPolicy.Type

const Settlement = Schema.Union([
  Schema.Struct({ action: Schema.Literal("sent") }),
  Schema.Struct({ action: Schema.Literal("dropped"), reason: Schema.String }),
])
const OutboxAttempt = Schema.Struct({
  token: Schema.String,
  workspace: Schema.String,
  channel: Schema.String,
  settlement: Schema.optional(Settlement),
})
type OutboxAttempt = typeof OutboxAttempt.Type

const State = Schema.Struct({
  outbox_attempts: Schema.Record(Schema.String, OutboxAttempt),
  sources: Schema.Record(Schema.String, SourceEntry),
  event_rules: Schema.Array(EventRule),
  observations: Schema.Array(Observation),
  recent_triggers: Schema.Array(RecentTrigger),
  desks: Schema.Record(Schema.String, Schema.String),
  proactive_counter: Schema.Struct({
    date: Schema.optional(Schema.String),
    count: Schema.optional(Schema.Int),
  }),
  attention_policy: AttentionPolicy,
})
type State = typeof State.Type

// Missing keys fall back to the same defaults as rho's normalize_state; wrong-typed values fail loudly at the boundary.
const StoredState = Schema.Struct({
  outbox_attempts: Schema.optional(State.fields.outbox_attempts),
  sources: Schema.optional(Schema.Record(Schema.String, SourceEntry)),
  event_rules: Schema.optional(Schema.Array(EventRule)),
  observations: Schema.optional(Schema.Array(Observation)),
  recent_triggers: Schema.optional(Schema.Array(RecentTrigger)),
  desks: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  proactive_counter: Schema.optional(State.fields.proactive_counter),
  attention_policy: Schema.optional(
    Schema.Struct({
      quiet_hours: Schema.optional(
        Schema.Struct({
          enabled: Schema.optional(Schema.Boolean),
          start: Schema.optional(Schema.String),
          end: Schema.optional(Schema.String),
          time_zone: Schema.optional(Schema.String),
        }),
      ),
      daily_proactive_limit: Schema.optional(Schema.Int),
    }),
  ),
})

function normalize(stored: typeof StoredState.Type): State {
  const quiet = stored.attention_policy?.quiet_hours

  return {
    outbox_attempts: stored.outbox_attempts ?? {},
    sources: stored.sources ?? {},
    event_rules: stored.event_rules ?? [],
    observations: stored.observations ?? [],
    recent_triggers: stored.recent_triggers ?? [],
    desks: stored.desks ?? {},
    proactive_counter: stored.proactive_counter ?? {},
    attention_policy: {
      quiet_hours: {
        enabled: quiet?.enabled ?? false,
        start: quiet?.start ?? "22:00",
        end: quiet?.end ?? "08:00",
        time_zone: quiet?.time_zone ?? "UTC",
      },
      daily_proactive_limit: stored.attention_policy?.daily_proactive_limit ?? 10,
    },
  }
}

const decodeState = (value: unknown): State => normalize(Schema.decodeUnknownSync(StoredState)(value ?? {}))

export type ChannelAdapter = (message: OutboxMessage) => unknown

const adapters = new Map<string, ChannelAdapter>()

type Gate =
  | { decision: "accept"; strength: "explicit" | "inferred"; matched_rules: EventRule[] }
  | { decision: "observe"; strength: "inferred"; matched_rules: EventRule[] }
  | { decision: "filtered"; strength: "none"; matched_rules: EventRule[] }

export type IngestResult =
  | { outcome: "disabled"; source_key: string }
  | {
      outcome: "observed"
      observation: Observation
      trigger: ExternalTrigger
      fanned_out_conversation_public_ids: string[]
    }
  | { outcome: "filtered" | "fanned_out"; trigger: ExternalTrigger; fanned_out_conversation_public_ids: string[] }
  | {
      outcome: string
      strength: "explicit" | "inferred"
      trigger: ExternalTrigger
      fanned_out_conversation_public_ids: string[]
      routed_conversation_public_id: string | null
    }

export type EnqueueResult =
  | { queued: false; suppressed_reason: string }
  | { queued: true; replayed: boolean; outbox_message: OutboxMessage }

export type DrainSettlement =
  | { public_id: string; outcome: "no_adapter" | "uncertain" | "sent" | "superseded" }
  | { public_id: string; outcome: "dropped"; reason: string }
  | { public_id: string; outcome: "failed"; error?: string }

export type ChannelsOverview = {
  sources: ChannelSource[]
  event_rules: EventRule[]
  attention_policy: AttentionPolicy
  observations: Observation[]
  desks: Record<string, string>
  active_adapters: string[]
}

export class Channels {
  private readonly adapters = new Map<string, ChannelAdapter>()
  constructor(
    private readonly store: Client["profile"]["storeEntries"],
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private get document() {
    return new StoreDocument(this.store, channelsNamespace, channelsKey, decodeState)
  }

  registerAdapter(prefix: string, handler: ChannelAdapter) {
    this.adapters.set(prefix, handler)

    return () => {
      if (this.adapters.get(prefix) === handler) this.adapters.delete(prefix)
    }
  }

  adapterFor(channel: string): ChannelAdapter | undefined {
    return (
      this.adapters.get(channel) ??
      [...this.adapters].find(([prefix]) => channel.startsWith(prefix + ":"))?.[1] ??
      Channels.adapterFor(channel)
    )
  }

  static registerAdapter(prefix: string, handler: ChannelAdapter) {
    if (!handler) throw new Error("adapter block is required")
    adapters.set(prefix, handler)
  }

  static unregisterAdapter(prefix: string) {
    adapters.delete(prefix)
  }

  static adapterFor(channel_key: string): ChannelAdapter | undefined {
    const exact = adapters.get(channel_key)

    if (exact) return exact
    for (const [prefix, handler] of adapters) {
      if (channel_key === prefix || channel_key.startsWith(prefix + ":")) return handler
    }
    return undefined
  }

  static registeredPrefixes(): string[] {
    return [...adapters.keys()].sort()
  }

  registeredPrefixes(): string[] {
    return [...new Set([...this.adapters.keys(), ...Channels.registeredPrefixes()])].sort()
  }

  async overview(): Promise<ChannelsOverview> {
    const state = await this.readState()

    return {
      sources: Object.values(state.sources),
      event_rules: [...state.event_rules],
      attention_policy: state.attention_policy,
      observations: [...state.observations],
      desks: state.desks,
      active_adapters: this.registeredPrefixes(),
    }
  }

  async sources(): Promise<ChannelSource[]> {
    return Object.values((await this.readState()).sources)
  }

  async upsertSource(input: {
    source_key: string
    name: string
    kind?: string
    enabled?: boolean
    target?: string
    accept_mode?: string
    allowed_senders?: readonly string[]
    allowed_bots?: readonly string[]
  }): Promise<ChannelSource> {
    const key = input.source_key.trim()

    if (!sourceKeyPattern.test(key))
      throw new ChannelsError("source_key must match [a-z0-9][a-z0-9:._-]{0,63}", "channel_source_invalid")

    const name = input.name.trim()

    if (name === "" || Buffer.byteLength(name) > 128)
      throw new ChannelsError("source name is required", "channel_source_invalid")

    const acceptMode = input.accept_mode?.trim() ?? "observe"

    if (!acceptModes.includes(acceptMode))
      throw new ChannelsError("accept_mode must be off, observe or auto", "channel_source_invalid")

    const kind = input.kind?.trim() ?? ""
    const target = input.target?.trim() ?? ""
    const saved = await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)
      const previous = state.sources[key]
      const entry: ChannelSource = {
        source_key: key,
        name,
        kind: kind === "" ? "webhook" : kind,
        enabled: input.enabled ?? true,
        target: target === "" ? personalBot : target,
        accept_mode: acceptMode,
        allowed_senders:
          input.allowed_senders === undefined ? (previous?.allowed_senders ?? []) : uniqueClean(input.allowed_senders),
        allowed_bots:
          input.allowed_bots === undefined ? (previous?.allowed_bots ?? []) : uniqueClean(input.allowed_bots),
        updated_at: this.clock().toISOString(),
      }

      return { ...state, sources: { ...state.sources, [key]: entry } }
    })
    return saved.sources[key]
  }

  async removeSource(source_key: string): Promise<ChannelSource> {
    const key = source_key.trim()
    let removed: ChannelSource | undefined

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)
      const sources = { ...state.sources }

      removed = sources[key]
      if (!removed) throw new ChannelsError("No channel source " + key, "channel_source_invalid")
      delete sources[key]
      return { ...state, sources }
    })
    return removed!
  }

  async attentionPolicy(): Promise<AttentionPolicy> {
    return (await this.readState()).attention_policy
  }

  async updateAttentionPolicy(input: {
    quiet_hours?: { enabled?: boolean; start?: string; end?: string; time_zone?: string }
    daily_proactive_limit?: number
  }): Promise<AttentionPolicy> {
    let saved: AttentionPolicy | undefined

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)
      const policy = {
        ...state.attention_policy,
        quiet_hours: { ...state.attention_policy.quiet_hours },
      }

      if (input.quiet_hours) {
        const start = input.quiet_hours.start ?? policy.quiet_hours.start
        const end = input.quiet_hours.end ?? policy.quiet_hours.end

        if (!hhMmPattern.test(start) || !hhMmPattern.test(end))
          throw new ChannelsError("quiet_hours start and end must use HH:MM (24-hour)", "attention_policy_invalid")

        policy.quiet_hours = {
          enabled: input.quiet_hours.enabled ?? policy.quiet_hours.enabled,
          start,
          end,
          time_zone: input.quiet_hours.time_zone ?? policy.quiet_hours.time_zone,
        }
      }
      if (input.daily_proactive_limit !== undefined) {
        if (
          !Number.isInteger(input.daily_proactive_limit) ||
          input.daily_proactive_limit < 1 ||
          input.daily_proactive_limit > 100
        )
          throw new ChannelsError("daily_proactive_limit must be between 1 and 100", "attention_policy_invalid")

        policy.daily_proactive_limit = input.daily_proactive_limit
      }
      quietHoursFormatter(policy.quiet_hours.time_zone)
      saved = policy
      return { ...state, attention_policy: policy }
    })
    return saved!
  }

  async eventRules(): Promise<EventRule[]> {
    return [...(await this.readState()).event_rules]
  }

  async createEventRoutine(input: {
    name: string
    source_key: string
    instructions: string
    pattern?: string
    does?: string
    enabled?: boolean
  }): Promise<EventRule> {
    const now = this.clock().toISOString()
    const entry: EventRule = {
      ...validateEventRule(input),
      public_id: crypto.randomUUID(),
      created_at: now,
      updated_at: now,
    }

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)

      return { ...state, event_rules: [...state.event_rules, entry] }
    })
    return entry
  }

  async updateEventRoutine(
    public_id: string,
    input: {
      name?: string
      source_key?: string
      instructions?: string
      pattern?: string
      does?: string
      enabled?: boolean
    },
  ): Promise<EventRule> {
    let updated: EventRule | undefined

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)

      if (!state.event_rules.some((rule) => rule.public_id === public_id))
        throw new ChannelsError("No event routine with public id " + public_id, "event_routine_invalid")

      const event_rules = state.event_rules.map((rule) => {
        if (rule.public_id !== public_id) return rule

        const validated = validateEventRule({
          name: input.name ?? rule.name,
          source_key: input.source_key ?? rule.source_key,
          instructions: input.instructions ?? rule.instructions,
          pattern: input.pattern === undefined ? rule.pattern : input.pattern,
          does: input.does ?? rule.does,
          enabled: input.enabled ?? rule.enabled,
        })

        updated = { ...rule, ...validated, updated_at: this.clock().toISOString() }
        return updated
      })

      return { ...state, event_rules }
    })
    return updated!
  }

  async removeEventRoutine(public_id: string): Promise<EventRule> {
    let removed: EventRule | undefined

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)

      removed = state.event_rules.find((rule) => rule.public_id === public_id)
      if (!removed) throw new ChannelsError("No event routine with public id " + public_id, "event_routine_invalid")
      return { ...state, event_rules: state.event_rules.filter((rule) => rule.public_id !== public_id) }
    })
    return removed!
  }

  // The workspace's canonical Personal Desk stays unarchived so WebUI, Personal Reach IM and Triggers share one desk.
  async ensurePersonalDesk(input: {
    client: Client
    workspace_public_id: string
    default_runner_executor_public_id?: string
    answering_user_public_id?: string
    owner_speaker_public_id?: string
    current_id?: string
  }): Promise<Conversation> {
    const workspaceId = input.workspace_public_id.trim()

    if (workspaceId === "") throw new ChannelsError("workspace_public_id is required", "channel_desk_invalid")

    const desired = memoryContext({ audience: "owner", speaker: input.owner_speaker_public_id })
    const workspace = input.client.workspace(workspaceId)
    const registered = (await this.readState()).desks[workspaceId]
    const candidates = new Set([input.current_id, registered])

    for (const existingId of candidates) {
      if (!existingId) continue
      const door = workspace.conversation(existingId)
      const conversation = await door.fetch().catch((error: unknown) => {
        if (error instanceof NotFound) return undefined
        throw error
      })

      if (conversation && !conversation.archived_at && (existingId === registered || isPersonalDesk(conversation))) {
        if (registered !== existingId) await this.selectPersonalDesk(conversation)
        if (input.owner_speaker_public_id && !isDeepStrictEqual(conversation.memory_context, desired))
          return door.setMemoryContext(desired)
        return conversation
      }
    }

    const created = await workspace.conversations.create(
      {
        title: "Personal Desk",
        metadata: {
          "opencode.surface": personalDeskSurface,
          "opencode.bot": personalBot,
          rho_bot_public_id: personalBot,
        },
        answering_user_public_id: input.answering_user_public_id,
        default_runner_executor_public_id: input.default_runner_executor_public_id ?? null,
        memory_context: desired,
      },
      { idempotencyKey: "personal-desk:" + workspaceId + ":" + (registered ?? input.current_id ?? "initial") },
    )

    await this.selectPersonalDesk(created.conversation)
    return created.conversation
  }

  async selectPersonalDesk(conversation: Conversation) {
    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)

      return { ...state, desks: { ...state.desks, [conversation.workspace_public_id]: conversation.public_id } }
    })
  }

  // Deterministic Gate: message text never alters permissions, and unowned inferred candidates in
  // observe mode log would_accept without waking the router.
  async ingest(input: {
    client: Client
    workspace_public_id: string
    source_key: string
    external_id: string
    thread_key: string
    text: string
    actor_id?: string
    actor_kind?: string
    addressed?: boolean
    delivery_mode?: "steer" | "steer_now" | "queue"
    payload?: Record<string, unknown>
    model?: string
    default_runner_executor_public_id?: string
    owner_speaker_public_id?: string
    route?: (target: string) => Promise<Conversation>
  }): Promise<IngestResult> {
    const sourceKey = input.source_key.trim()
    const externalId = input.external_id.trim()
    const threadKey = input.thread_key.trim()

    if (sourceKey === "" || externalId === "" || threadKey === "" || input.text.trim() === "")
      throw new ChannelsError(
        "source_key, external_id, thread_key and non-empty text are required",
        "channel_ingest_invalid",
      )

    const kind = actorKindOf(input.actor_kind)
    const state = await this.readState()
    const source = state.sources[sourceKey] ?? defaultSource(sourceKey)

    if (!source.enabled) return { outcome: "disabled", source_key: sourceKey }

    const gate = evaluateGate({
      source,
      rules: state.event_rules,
      actor_id: input.actor_id,
      actor_kind: kind,
      addressed: input.addressed === true,
      text: input.text,
      thread_key: threadKey,
    })
    const workspace = input.client.workspace(input.workspace_public_id)
    const trigger: IngestTrigger = {
      source_key: sourceKey,
      external_id: externalId,
      thread_key: threadKey,
      text: input.text,
      actor_id: input.actor_id,
      actor_kind: kind,
      addressed: false,
      payload: input.payload ?? {},
    }

    if (gate.decision === "observe") {
      const observation = await this.recordObservation({
        source_key: sourceKey,
        external_id: externalId,
        thread_key: threadKey,
        decision: "would_accept",
        matched_rules: gate.matched_rules.map((rule) => rule.name),
        preview: Array.from(input.text).slice(0, 180).join(""),
      })
      const fanned = await workspace.triggers.create(trigger)

      if (fanned.fanned_out_conversation_public_ids.length)
        await this.rememberTrigger(input.workspace_public_id, fanned.trigger)

      return {
        outcome: "observed",
        observation,
        trigger: fanned.trigger,
        fanned_out_conversation_public_ids: fanned.fanned_out_conversation_public_ids,
      }
    }
    if (gate.decision === "filtered") {
      const fanned = await workspace.triggers.create(trigger)

      if (fanned.fanned_out_conversation_public_ids.length)
        await this.rememberTrigger(input.workspace_public_id, fanned.trigger)

      return {
        outcome: fanned.fanned_out_conversation_public_ids.length === 0 ? "filtered" : "fanned_out",
        trigger: fanned.trigger,
        fanned_out_conversation_public_ids: fanned.fanned_out_conversation_public_ids,
      }
    }

    if (!input.route && source.target !== personalBot)
      throw new ChannelsError("Unknown editable channel target.", "channel_target_invalid")

    const desk = input.route ? await input.route(source.target) : await this.ensurePersonalDesk(input)
    const ingested = await workspace.triggers.create({
      ...trigger,
      text: decorateTriggerText(input.text, sourceKey, threadKey, externalId, gate),
      addressed: true,
      delivery_mode: input.delivery_mode,
      router_conversation_public_id: desk.public_id,
      model: input.model,
    })

    await this.rememberTrigger(input.workspace_public_id, ingested.trigger)
    return {
      outcome: ingested.outcome,
      strength: gate.strength,
      trigger: ingested.trigger,
      fanned_out_conversation_public_ids: ingested.fanned_out_conversation_public_ids,
      routed_conversation_public_id: ingested.routed_conversation_public_id,
    }
  }

  async resolveTriggerPublicId(input: {
    workspace_public_id: string
    trigger_public_id?: string
    source_key?: string
    thread_key?: string
    external_id?: string
  }): Promise<string | null> {
    const candidate = input.trigger_public_id?.trim() ?? ""

    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)) return candidate

    const source = input.source_key?.trim()
    const thread = input.thread_key?.trim()
    const external = input.external_id?.trim() || (candidate === "latest" ? "" : candidate)
    const recent = (await this.readState()).recent_triggers.filter(
      (row) =>
        row.workspace_public_id === input.workspace_public_id &&
        (!source || row.source_key === source) &&
        (!thread || row.thread_key === thread),
    )

    if (external) {
      const matches = recent.filter((row) => row.external_id === external)

      return matches.length === 1 ? matches[0].trigger_public_id : null
    }
    return candidate === "latest" || (source && thread) ? (recent[0]?.trigger_public_id ?? null) : null
  }

  // Enqueue a 4-purpose reply onto the durable Outbox, honoring quiet hours and the daily
  // proactive cap for unsolicited acknowledgement/result updates.
  async enqueueReply(input: {
    client: Client
    workspace_public_id: string
    channel_key: string
    thread_key: string
    body: string
    purpose?: string
    conversation_public_id?: string
    proactive?: boolean
    metadata?: Record<string, unknown>
    idempotency_key?: string
  }): Promise<EnqueueResult> {
    const purpose = replyPurposeOf(input.purpose)
    const body = input.body.trim()
    const channel = input.channel_key.trim()

    if (channel.split(":", 1)[0] === "telegram" && body.length > telegramTextLimit)
      throw new ChannelsError(
        "Split Telegram replies into messages of at most " + telegramTextLimit + " UTF-16 units each",
        "channel_reply_invalid",
      )
    if (body === "") throw new ChannelsError("reply body is required", "channel_reply_invalid")

    if (input.proactive === true && (purpose === "acknowledgement" || purpose === "result")) {
      const refusal = await this.proactiveRefusal()

      if (refusal) return { queued: false, suppressed_reason: refusal }
    }

    const created = await input.client.workspace(input.workspace_public_id).outboxMessages.create(
      {
        channel_key: channel,
        thread_key: input.thread_key.trim(),
        body,
        purpose,
        conversation_public_id: input.conversation_public_id,
        metadata: input.metadata ?? {},
      },
      { idempotencyKey: input.idempotency_key ?? crypto.randomUUID() },
    )

    if (input.proactive === true && !created.replayed) await this.recordProactiveSend()
    return { queued: true, replayed: created.replayed, outbox_message: created.outbox_message }
  }

  async drainOutbox(input: {
    client: Client
    workspace_public_id: string
    channel_key?: string
    limit?: number
    lease_seconds?: number
  }): Promise<DrainSettlement[]> {
    const outbox = input.client.workspace(input.workspace_public_id).outboxMessages
    const claimed = await outbox.claim({
      channel_key: input.channel_key,
      limit: input.limit ?? 20,
      lease_seconds: input.lease_seconds ?? 30,
    })
    const { outbox_attempts } = await this.readState()
    const claimedIds = new Set(claimed.map((message) => message.public_id))
    const results: DrainSettlement[] = []
    const settle = async (id: string, receipt: OutboxAttempt, settlement: typeof Settlement.Type) => {
      await outbox.settle(id, settlement)
      await this.forgetOutboxAttempt(id, receipt)

      if (settlement.action === "sent") {
        results.push({ public_id: id, outcome: "sent" })
        return
      }
      if (settlement.reason === "delivery_uncertain") {
        results.push({ public_id: id, outcome: "uncertain" })
        return
      }
      results.push({ public_id: id, outcome: "dropped", reason: settlement.reason })
    }

    for (const [id, receipt] of Object.entries(outbox_attempts)) {
      if (!receipt.settlement || receipt.workspace !== input.workspace_public_id || claimedIds.has(id)) continue
      if (input.channel_key && receipt.channel !== input.channel_key) continue

      await settle(id, receipt, receipt.settlement).catch((error: unknown) => {
        if (!(error instanceof APIError) || ![403, 404].includes(error.status)) throw error
      })
    }
    for (const message of claimed) {
      const id = message.public_id
      const adapter = this.adapterFor(message.channel_key)

      if (!adapter && !outbox_attempts[id]) {
        results.push({ public_id: id, outcome: "no_adapter" })
        continue
      }

      const attempt = { token: crypto.randomUUID(), workspace: input.workspace_public_id, channel: message.channel_key }
      const held = (
        await changeDocument(this.document, (current) => {
          const state = current ?? decodeState(null)

          if (state.outbox_attempts[id]) return state
          return { ...state, outbox_attempts: { ...state.outbox_attempts, [id]: attempt } }
        })
      ).outbox_attempts[id]

      if (held.settlement) {
        await settle(id, held, held.settlement)
        continue
      }

      // An earlier in-flight send may already have reached the external service.
      const verdict =
        held.token === attempt.token && adapter
          ? await Promise.resolve()
              .then(() => adapter(message))
              .catch(() => "uncertain")
          : "uncertain"
      const pair = Array.isArray(verdict) && verdict.length === 2 ? verdict : undefined

      if (pair?.[0] === "failed") {
        if (!(await this.forgetOutboxAttempt(id, held))) {
          results.push({ public_id: id, outcome: "superseded" })
          continue
        }
        const error = String(pair[1])

        await outbox.settle(id, { action: "failed", error })
        results.push({ public_id: id, outcome: "failed", error })
        continue
      }

      const settlement: typeof Settlement.Type =
        verdict === "sent" || pair?.[0] === "sent"
          ? { action: "sent" }
          : {
              action: "dropped",
              reason:
                pair?.[0] === "dropped"
                  ? String(pair[1])
                  : verdict === "dropped"
                    ? "channel_gone"
                    : "delivery_uncertain",
            }
      const receipt = (
        await changeDocument(this.document, (current) => {
          const state = current ?? decodeState(null)

          if (!isDeepStrictEqual(state.outbox_attempts[id], held)) return state
          return { ...state, outbox_attempts: { ...state.outbox_attempts, [id]: { ...held, settlement } } }
        })
      ).outbox_attempts[id]

      if (!receipt?.settlement || receipt.token !== held.token) {
        results.push({ public_id: id, outcome: "superseded" })
        continue
      }
      await settle(id, receipt, receipt.settlement)
    }
    return results
  }

  private async forgetOutboxAttempt(id: string, receipt: OutboxAttempt) {
    let removed = false

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)

      removed = isDeepStrictEqual(state.outbox_attempts[id], receipt)
      if (!removed) return state
      const outbox_attempts = { ...state.outbox_attempts }

      delete outbox_attempts[id]
      return { ...state, outbox_attempts }
    })
    return removed
  }

  private async readState(): Promise<State> {
    return (await this.document.read()) ?? decodeState(null)
  }

  private async recordObservation(input: {
    source_key: string
    external_id: string
    thread_key: string
    decision: string
    matched_rules: string[]
    preview: string
  }): Promise<Observation> {
    const entry: Observation = { public_id: crypto.randomUUID(), ...input, observed_at: this.clock().toISOString() }

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)

      return { ...state, observations: [entry, ...state.observations].slice(0, maxObservations) }
    })
    return entry
  }

  private async rememberTrigger(workspace_public_id: string, trigger: ExternalTrigger): Promise<void> {
    const input = {
      workspace_public_id,
      source_key: trigger.source_key,
      thread_key: trigger.thread_key,
      external_id: trigger.external_id,
      trigger_public_id: trigger.public_id,
    }

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)
      const seen = new Set<string>()
      const recent_triggers = [input, ...state.recent_triggers]
        .filter((row) => {
          if (seen.has(row.trigger_public_id)) return false
          seen.add(row.trigger_public_id)
          return true
        })
        .slice(0, maxObservations)

      return { ...state, recent_triggers }
    })
  }

  private async proactiveRefusal(): Promise<string | undefined> {
    const state = await this.readState()
    const policy = state.attention_policy
    const now = this.clock()

    if (
      policy.quiet_hours.enabled &&
      withinQuietHours(now, policy.quiet_hours.start, policy.quiet_hours.end, policy.quiet_hours.time_zone)
    )
      return "quiet_hours"

    const today = now.toISOString().slice(0, 10)
    const sent = state.proactive_counter.date === today ? (state.proactive_counter.count ?? 0) : 0

    if (sent >= policy.daily_proactive_limit) return "daily_limit_exceeded"
    return undefined
  }

  private async recordProactiveSend(): Promise<void> {
    const today = this.clock().toISOString().slice(0, 10)

    await changeDocument(this.document, (current) => {
      const state = current ?? decodeState(null)
      const count = state.proactive_counter.date === today ? (state.proactive_counter.count ?? 0) + 1 : 1

      return { ...state, proactive_counter: { date: today, count } }
    })
  }
}

function defaultSource(source_key: string): ChannelSource {
  return {
    source_key,
    name: source_key,
    kind: source_key.startsWith("telegram") ? "telegram" : "webhook",
    enabled: true,
    target: personalBot,
    accept_mode: "observe",
    allowed_senders: [],
    allowed_bots: [],
  }
}

function evaluateGate(input: {
  source: ChannelSource
  rules: readonly EventRule[]
  actor_id?: string
  actor_kind: "human" | "bot" | "system"
  addressed: boolean
  text: string
  thread_key: string
}): Gate {
  const senders = input.source.allowed_senders
  const bots = input.source.allowed_bots
  const senderAllowed =
    senders.length === 0 || (input.actor_id !== undefined && input.actor_id !== "" && senders.includes(input.actor_id))

  if (input.actor_kind === "human" && input.addressed && senderAllowed)
    return { decision: "accept", strength: "explicit", matched_rules: [] }
  if (input.source.accept_mode === "off") return { decision: "filtered", strength: "none", matched_rules: [] }
  if (input.actor_kind === "bot" && bots.length > 0 && !bots.includes(input.actor_id ?? ""))
    return { decision: "filtered", strength: "none", matched_rules: [] }

  const matching = input.rules.filter(
    (rule) =>
      rule.enabled &&
      (rule.source_key === "*" || rule.source_key === input.source.source_key) &&
      ruleMatches(rule.pattern, input.text, input.thread_key),
  )

  if (matching.length === 0) return { decision: "filtered", strength: "none", matched_rules: [] }
  if (input.source.accept_mode === "observe")
    return { decision: "observe", strength: "inferred", matched_rules: matching }
  return { decision: "accept", strength: "inferred", matched_rules: matching }
}

function ruleMatches(pattern: string | undefined, text: string, thread_key: string): boolean {
  if (pattern === undefined || pattern.trim() === "") return true

  const needle = pattern.toLowerCase()

  return text.toLowerCase().includes(needle) || thread_key.toLowerCase().includes(needle)
}

function decorateTriggerText(
  text: string,
  source_key: string,
  thread_key: string,
  external_id: string,
  gate: Gate,
): string {
  const header = `[Source: ${source_key} · Thread: ${thread_key} · ExternalID: ${external_id} · Strength: ${gate.strength}]`

  if (gate.matched_rules.length === 0) return header + "\n" + text

  const directives = gate.matched_rules
    .map((rule) => {
      const note =
        rule.does === "check_in" ? "(Check-in only: stay silent unless action is needed)" : "(Act within approvals)"

      return `- Rule ${rule.name} ${note}: ${rule.instructions}`
    })
    .join("\n")

  return `${header}\nMatched proactive rules:\n${directives}\n\n${text}`
}

function validateEventRule(input: {
  name: string
  source_key: string
  instructions: string
  pattern?: string
  does?: string
  enabled?: boolean
}): { name: string; source_key: string; pattern?: string; instructions: string; does: string; enabled: boolean } {
  const name = input.name.trim()

  if (name === "" || Buffer.byteLength(name) > 128)
    throw new ChannelsError("routine name is required (max 128 bytes)", "event_routine_invalid")

  const sourceKey = input.source_key.trim()

  if (sourceKey !== "*" && !sourceKeyPattern.test(sourceKey))
    throw new ChannelsError("source_key must be * or a valid source identifier", "event_routine_invalid")

  const instructions = input.instructions.trim()

  if (instructions === "" || Buffer.byteLength(instructions) > 8192)
    throw new ChannelsError("instructions are required (max 8192 bytes)", "event_routine_invalid")

  const does = input.does?.trim() ?? "act"

  if (!doesModes.includes(does)) throw new ChannelsError("does must be act or check_in", "event_routine_invalid")

  const pattern = input.pattern?.trim() ?? ""
  const row: {
    name: string
    source_key: string
    pattern?: string
    instructions: string
    does: string
    enabled: boolean
  } = {
    name,
    source_key: sourceKey,
    instructions,
    does,
    enabled: input.enabled ?? true,
  }

  if (pattern !== "") row.pattern = pattern
  return row
}

function actorKindOf(value: string | undefined): "human" | "bot" | "system" {
  const kind = value?.trim() ?? ""

  if (kind === "" || kind === "human") return "human"
  if (kind === "bot" || kind === "system") return kind
  throw new ChannelsError("actor_kind must be human, bot or system", "channel_ingest_invalid")
}

function replyPurposeOf(value: string | undefined): "acknowledgement" | "answer" | "attention" | "result" {
  const purpose = value === undefined ? "result" : value.trim()

  if (purpose === "acknowledgement" || purpose === "answer" || purpose === "attention" || purpose === "result")
    return purpose
  throw new ChannelsError("purpose must be acknowledgement, answer, attention or result", "channel_reply_invalid")
}

function uniqueClean(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter((value) => value !== ""))]
}

// Compare wall-clock time so overnight windows and DST use the configured local time.
function withinQuietHours(now: Date, start: string, end: string, timeZone: string): boolean {
  const current = quietHoursFormatter(timeZone).format(now)

  if (start <= end) return current >= start && current < end
  return current >= start || current < end
}

function quietHoursFormatter(timeZone: string) {
  try {
    if (/^[+-]/.test(timeZone)) throw new RangeError("Offset is not a time zone")
    return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  } catch {
    throw new ChannelsError("quiet_hours time_zone must be an IANA time zone", "attention_policy_invalid")
  }
}

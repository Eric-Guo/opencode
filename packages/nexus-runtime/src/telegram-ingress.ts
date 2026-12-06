import { executionSnapshot, repairTaskKey } from "./execution"
import { createHash } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import { Schema } from "effect"
import {
  APIError,
  MalformedResponse,
  TransportError,
  type ExecutionDecision,
  type Input,
  type JsonValue,
  type OutboxMessage,
} from "@cybros/agent"
import type { Nexus } from "@opencode/schema/nexus"
import type { NexusApplication } from "./application"
import { StoreDocument } from "./document"
import { TelegramSettings, type TelegramBinding } from "./telegram-settings"
import { TelegramRawUpdate, TelegramUpdate } from "./telegram-update"
import {
  TelegramAPI,
  TelegramError,
  TelegramRefusal,
  TelegramUncertain,
  telegramChunks,
  telegramBytes,
  telegramTextLimit,
} from "./telegram-api"
import { telegramConversationCommand, telegramSessionSwitch, telegramTrackConversations } from "./telegram-commands"
import { conversationMemory } from "./memory-commands"
import { telegramSetup } from "./telegram-setup"
import { recordJobExecutions, telegramJob } from "./telegram-schedules"
import { parseJob, scheduleTime } from "./jobs"
import { telegramJobDiscovery } from "./telegram-job-discovery"
import { telegramParticipate } from "./telegram-participation"
import { telegramWorkers } from "./telegram-workers"
import { telegramCandidates, telegramExecution } from "./telegram-candidates"
import { publishedArtifacts } from "./published-artifacts"
import { telegramExportedResult, telegramPreview, telegramRender } from "./telegram-render"
import { TelegramTransport } from "./telegram-transport"
import { TelegramProgress, telegramAction } from "./telegram-progress"
import { telegramMenu, telegramHelp } from "./telegram-menu"
import { personalBot } from "./personal-desk"
import {
  TelegramConnectionState,
  TelegramState,
  telegramMigrateRoom,
  telegramRoom,
  telegramRoomChange,
  telegramState,
  type TelegramBatch,
  type TelegramDelivery,
  type TelegramWork,
} from "./telegram-state"

const Identity = Schema.Struct({
  id: Schema.Int,
  username: Schema.String,
  is_bot: Schema.Literal(true),
  can_read_all_group_messages: Schema.optional(Schema.Boolean),
})
const ChatMembership = Schema.Struct({ status: Schema.String })
const Bot = Schema.Struct({
  configuration: Schema.optional(Schema.Struct({ default_model: Schema.optional(Schema.NullOr(Schema.String)) })),
  settings: Schema.Struct({
    audience: Schema.Literals(["owner", "external"]),
    welcome_message: Schema.NullOr(Schema.String),
    home_workspace_public_id: Schema.NullOr(Schema.String),
  }),
  current: Schema.NullOr(Schema.Struct({ public_id: Schema.String, workspace_public_id: Schema.String })),
})
const Selected = Schema.Struct({
  selected: Schema.Struct({ public_id: Schema.String, workspace_public_id: Schema.String }),
})
const Sent = Schema.Struct({ message_id: Schema.Int })
const queueUsage =
  "Use /queue list, /queue edit N TEXT, /queue cancel N, or /queue reschedule N in DURATION|at TIME|now."
const File = Schema.Struct({ file_path: Schema.String, file_size: Schema.optional(Schema.Number) })
type StateDocument = StoreDocument<TelegramState>

/** Connections own physical polling. Bot state owns durable sources, requester routes and delivery receipts. */
export class TelegramIngress {
  readonly settings
  private readonly stopped = new AbortController()
  private readonly signal: AbortSignal
  private readonly connections = new Map<string, StoreDocument<typeof TelegramConnectionState.Type>>()
  private readonly states = new Map<string, StateDocument>()
  private readonly clients = new Map<string, TelegramAPI>()
  private readonly transports = new Map<string, TelegramTransport>()
  private readonly issues = new Map<string, string>()
  private readonly progress = new TelegramProgress((id) => this.transport(id))
  private running?: Promise<void>
  private unregisterOutbox?: () => void
  private identitySlot = Promise.resolve()
  private readonly menus = new Set<string>()

  constructor(
    input: unknown,
    private readonly options: {
      application(): NexusApplication
      signal: AbortSignal
      configure?: (operations: Nexus.ExtensionChange["operations"]) => Promise<unknown>
      origin?: string
    },
  ) {
    this.settings = new TelegramSettings(input)
    this.signal = AbortSignal.any([options.signal, this.stopped.signal])
  }

  run() {
    if (this.running) return this.running
    this.unregisterOutbox = this.application().channels.registerAdapter("telegram", (message) =>
      this.deliverOutbox(message),
    )
    this.running ??= Promise.all([
      ...Object.entries(this.settings.connections)
        .filter(([, row]) => row.enabled && row.token)
        .map(async ([id]) => {
          while (!this.signal.aborted) {
            try {
              const wait = await this.poll(id)
              if (wait) await setTimeout(wait, undefined, { signal: this.signal })
              else this.issues.delete(id)
            } catch (error) {
              if (this.signal.aborted) break
              this.issues.set(id, error instanceof Error ? error.message : "Telegram reconciliation failed.")
              await setTimeout(
                error instanceof TelegramError && error.retryAfter !== undefined ? error.retryAfter * 1000 : 3000,
                undefined,
                { signal: this.signal },
              ).catch(() => {})
            }
          }
        }),
      ...(Object.values(this.settings.connections).some((row) => row.enabled && row.token) ? [this.pumpOutbox()] : []),
    ]).then(() => {})
    return this.running
  }

  async close() {
    this.unregisterOutbox?.()
    this.stopped.abort()
    await this.running
  }

  /** A failed pass never kills the pump; the next interval retries it. */
  private async pumpOutbox() {
    while (!this.signal.aborted) {
      try {
        await this.drainOutbox()
      } catch {
        if (this.signal.aborted) break
      }
      await setTimeout(2000, undefined, { signal: this.signal }).catch(() => {})
    }
  }

  async drainOutbox() {
    const { client, workspaces, channels } = this.application()
    const keys = Object.entries(this.settings.connections)
      .filter(([, row]) => row.enabled && row.token)
      .map(([id]) => "telegram:" + id)

    if (keys.length === 1) keys.push("telegram")
    for (const workspace of await workspaces.list({ signal: this.signal })) {
      for (const channel_key of keys) {
        await channels
          .drainOutbox({
            client,
            workspace_public_id: workspace.public_id,
            channel_key,
            limit: 10,
            lease_seconds: 30,
          })
          .catch((error: unknown) => {
            if (!(error instanceof APIError) || ![403, 404].includes(error.status)) throw error
          })
      }
    }
  }

  /** Proactive outbox delivery shares the connection budget; the verdict contract mirrors rho's adapter. */
  async deliverOutbox(
    message: OutboxMessage,
  ): Promise<"sent" | "uncertain" | ["dropped", string] | ["failed", string]> {
    if (message.body.length > telegramTextLimit) return ["dropped", "channel_ignored"]

    const separator = message.channel_key.indexOf(":")
    const prefix = separator === -1 ? message.channel_key : message.channel_key.slice(0, separator)

    if (prefix !== "telegram") return ["failed", "unsupported_channel_key"]

    const requested = separator === -1 ? "" : message.channel_key.slice(separator + 1)
    const active = Object.entries(this.settings.connections).filter(([, row]) => row.enabled && row.token)

    if (requested === "" && active.length !== 1) return ["failed", "ambiguous_or_missing_telegram_connection"]

    const id = requested === "" ? active[0][0] : requested
    const target = this.settings.connections[id]

    if (!target?.enabled || !target.token) return ["failed", "telegram_connection_unavailable"]

    const split = message.thread_key.indexOf(":")
    const chat = split === -1 ? message.thread_key : message.thread_key.slice(0, split)
    const topic = split === -1 ? "" : message.thread_key.slice(split + 1)

    if (chat === "") return ["dropped", "channel_gone"]
    if (topic !== "" && !/^[+-]?\d+$/.test(topic)) return ["dropped", "channel_gone"]

    const params: { chat_id: string; text: string; message_thread_id?: number } = { chat_id: chat, text: message.body }

    if (topic !== "") params.message_thread_id = Number(topic)

    try {
      const sent = await this.transport(id).send(
        { connection: id, chat, topic: topic === "" ? null : Number(topic), group: chat.startsWith("-") },
        Date.now(),
        (api) => api.call("sendMessage", params),
      )

      return sent ? "sent" : ["failed", "rate_limited"]
    } catch (error) {
      // A 5xx refusal is an ambiguous unavailable on the wire: the send may have occurred.
      if (error instanceof TelegramError && error.code >= 500) return "uncertain"
      if (error instanceof TelegramError) {
        const description = error.description ?? error.message
        const text = description.toLowerCase()

        if (
          error.code === 403 ||
          text.includes("chat not found") ||
          text.includes("thread not found") ||
          text.includes("kicked")
        )
          return ["dropped", "channel_gone"]
        return ["failed", description]
      }
      if (error instanceof TelegramUncertain) return "uncertain"
      return "uncertain"
    }
  }

  status() {
    return {
      connections: Object.entries(this.settings.connections).map(([id, row]) => ({
        id,
        name: row.name,
        enabled: row.enabled,
        configured: !!row.token,
        issue: this.issues.get(id) ?? null,
      })),
      bots: Object.entries(this.settings.bots).map(([id, row]) => ({ id, ...row })),
    }
  }

  async command(input: JsonValue): Promise<JsonValue> {
    const action = Schema.decodeUnknownSync(
      Schema.Struct({ action: Schema.String, id: Schema.optional(Schema.String) }),
    )(input)
    if (action.action === "telegram.bot.configure") {
      if (!action.id) throw new Error("Select an editable application Bot.")
      await this.application().bots.command({ action: "bot.read", id: action.id })
    }
    const configure = this.options.configure
    const setup = await telegramSetup(
      input,
      this.settings,
      configure &&
        (async (operations) => {
          if (action.action === "telegram.bot.configure" && action.id) {
            const binding = this.settings.bots[action.id]
            if (binding?.target && binding.connection_public_id) {
              // The old target may be lost as soon as the new configuration is published.
              const document = this.state(action.id)
              const state = await document.read()
              if (state && telegramMigrateRoom(state, bindingRoute(binding)) !== state)
                await document.change((current) => telegramMigrateRoom(current!, bindingRoute(binding)))
            }
          }
          return configure(operations)
        }),
    )
    if (setup !== undefined) return Schema.decodeUnknownSync(Schema.MutableJson)(setup)
    const value = Schema.decodeUnknownSync(
      Schema.Struct({
        action: Schema.String,
        id: Schema.optional(Schema.String),
        delivery: Schema.optional(Schema.String),
        list: Schema.optional(Schema.Literals(["allowed_users", "allowed_chats", "ignored_users"])),
        operation: Schema.optional(Schema.Literals(["add", "remove"])),
        value: Schema.optional(Schema.String),
      }),
    )(input)
    if (value.action === "telegram.status") return this.status()
    if (!value.id) throw new Error("Select a Telegram Bot or Connection.")
    if (value.action === "telegram.connection.check") return this.identity(value.id)
    const binding = this.settings.bots[value.id]
    if (!binding) throw new Error("Unknown Telegram Bot binding.")
    const document = this.state(value.id)
    if (value.action === "telegram.access") {
      if (!value.list || !value.operation || !value.value)
        return Schema.decodeUnknownSync(Schema.MutableJson)(((await document.read()) ?? telegramState()).access)
      return Schema.decodeUnknownSync(Schema.MutableJson)(
        (
          await document.change((state) => {
            const current = state ?? telegramState()
            return withTelegramAccess(
              current,
              binding,
              accessChange(binding, current.access, value.list!, value.operation!, value.value!),
            )
          })
        ).access,
      )
    }
    if (value.action === "telegram.deliveries") {
      const state = (await document.read()) ?? telegramState()
      const describe = (row: TelegramDelivery, retryable: boolean) => ({
        id: row.id,
        status: row.status,
        kind: row.kind,
        chat: row.route.chat,
        topic: row.route.topic,
        retryable,
      })
      return [
        ...state.deliveries.map((row) => describe(row, retryableDelivery(row))),
        ...(state.messages ?? []).filter(retryableDelivery).map((row) => describe(row, false)),
      ]
    }
    if (value.action === "telegram.delivery.retry") {
      if (!value.delivery) throw new Error("Select an uncertain or refused delivery.")
      await document.change((state) => {
        if (!state?.deliveries.some((row) => row.id === value.delivery && retryableDelivery(row)))
          throw new Error("This delivery is not eligible for an explicit retry.")
        return {
          ...state,
          deliveries: state.deliveries.map((row) => (row.id === value.delivery ? { ...row, status: "pending" } : row)),
        }
      })
      return { retry_requested: true }
    }
    throw new Error("Unknown Telegram command.")
  }

  async poll(connection: string, now?: number) {
    const retry = (await this.connection(connection).read())?.retry ?? 0
    const started = now ?? Date.now()
    if (retry > started) return retry - started

    try {
      await this.pollUpdates(connection, now)
    } catch (error) {
      if (error instanceof TelegramError && error.retryAfter !== undefined)
        await this.transport(connection).throttle(error.retryAfter, now ?? Date.now())

      throw error
    }
  }

  private async pollUpdates(connection: string, now?: number) {
    await this.identity(connection)
    const current = (await this.connection(connection).read())!
    if (current.pending) {
      await this.ingest(connection, current.pending.update, now)
      return
    }

    await this.tick(connection, now)
    const active = (
      await Promise.all(
        Object.entries(this.settings.bots)
          .filter(([, row]) => row.connection_public_id === connection)
          .map(async ([id]) => this.state(id).read()),
      )
    ).some((row) => row && (row.batches.length || row.work.some((work) => !work.terminal)))
    const updates = Schema.decodeUnknownSync(Schema.Array(Schema.MutableJson))(
      await this.api(connection).call("getUpdates", {
        offset: current.offset,
        timeout: active ? 1 : 12,
        allowed_updates: ["message", "callback_query", "stopped_message_generation"],
      }),
    )
    for (const raw of updates) await this.ingest(connection, raw, now)
    await this.tick(connection, now)
  }

  async identity(connection: string) {
    const found = this.settings.connections[connection]
    if (!found?.token) throw new Error("Configure this Telegram Connection token first.")
    const physical = Schema.decodeUnknownSync(Identity)(await this.api(connection).call("getMe", {}))
    const identity = { id: String(physical.id), username: physical.username }
    const previous = this.identitySlot
    const released = Promise.withResolvers<void>()
    this.identitySlot = released.promise
    await previous
    try {
      for (const id of Object.keys(this.settings.connections).filter((id) => id !== connection)) {
        if ((await this.connection(id).read())?.identity?.id === identity.id)
          throw new Error("This physical Telegram bot already belongs to another Connection.")
      }
      const saved = await this.connection(connection).change((state) => {
        if (state?.identity && state.identity.id !== identity.id)
          throw new Error(
            "This token identifies another physical Telegram bot. Create a separate Connection; the existing polling offset was preserved.",
          )
        return { ...state, offset: state?.offset ?? 0, identity }
      })
      if (!this.menus.has(connection)) {
        await this.api(connection)
          .call("setMyCommands", {
            commands: telegramMenu.map((row) => ({ command: row.command, description: row.description })),
          })
          .then(() => this.menus.add(connection))
          .catch((error: unknown) => {
            if (error instanceof TelegramError && error.retryAfter !== undefined) throw error
          })
      }
      return saved.identity!
    } finally {
      released.resolve()
    }
  }

  async ingest(connection: string, raw: unknown, now = Date.now()) {
    const incoming = Schema.decodeUnknownSync(TelegramRawUpdate)(raw)
    const document = this.connection(connection)
    const state = await document.read()
    if (incoming.update_id < (state?.offset ?? 0)) return
    if (state?.pending && state.pending.update.update_id !== incoming.update_id)
      throw new Error("Telegram's previous update has not been acknowledged.")

    const update = new TelegramUpdate(state?.pending?.update ?? incoming)
    const selected = state?.pending ?? (await this.selectBot(connection, update))
    if (selected) {
      if (!state?.pending)
        await document.change((current) => ({
          offset: 0,
          identity: null,
          ...current,
          pending: { ...selected, received_at: now, update: incoming },
        }))
      const binding = this.settings.bots[selected.bot]
      if (!binding?.enabled || binding.connection_public_id !== connection)
        throw new Error("Telegram's pending update needs its original Bot binding.")

      await this.dispatch(connection, selected.bot, binding, update, selected.exact, now, state?.pending?.received_at)
    }

    await document.change((current) => ({ identity: null, ...current, pending: null, offset: update.id + 1 }))
  }

  private async selectBot(connection: string, update: TelegramUpdate) {
    if (!update.supported) return
    const bots = Object.entries(this.settings.bots).filter(
      ([, row]) => row.enabled && row.connection_public_id === connection,
    )
    const exact = bots.find(([, row]) => row.target?.chat_id === update.chat && row.target.topic_id === update.topic)
    if (exact) return { bot: exact[0], exact: true }

    for (const [id] of bots) {
      const state = await this.state(id).read()
      if (
        state?.work.some((work) =>
          [work.route, ...(work.result_route ? [work.result_route] : [])].some(
            (route) => route.chat === update.chat && route.topic === update.topic && route.connection === connection,
          ),
        )
      )
        return { bot: id, exact: false }
    }
  }

  private async dispatch(
    connection: string,
    id: string,
    binding: TelegramBinding,
    update: TelegramUpdate,
    exact: boolean,
    currentTime: number,
    receivedAt?: number,
  ) {
    const now = receivedAt ?? currentTime
    const identity = (await this.connection(connection).read())?.identity ?? (await this.identity(connection))
    const command = update.command(identity.username)
    if (command?.name === "addressed_elsewhere") return
    const document = this.state(id)
    const stored = (await document.read()) ?? telegramState()
    const state = telegramMigrateRoom(stored, bindingRoute(binding))
    if (stored !== state) await document.change((current) => telegramMigrateRoom(current!, bindingRoute(binding)))
    if (state.control?.update !== update.id && update.stale(now, binding.stale_after)) return
    if ((state.consumed[connection] ?? -1) >= update.id) return
    const owner = binding.owner_id === update.requester
    const route = { connection, chat: update.chat, topic: update.topic, group: update.group }
    const room = telegramRoom(state, route)
    const finish = async (text?: string, edit?: (state: TelegramState) => TelegramState) => {
      await document.change((current) => {
        const state = edit ? edit(current ?? telegramState()) : (current ?? telegramState())
        return {
          ...state,
          consumed: { ...state.consumed, [connection]: update.id },
          control: null,
          deliveries: text
            ? telegramChunks(text.slice(0, 12000)).reduce(
                (rows, text, index) =>
                  enqueue(rows, {
                    id: key(id, connection, update.id, "notice", index),
                    route,
                    requester: update.requester,
                    text,
                    kind: "notice",
                    status: "pending",
                  }),
                [...state.deliveries],
              )
            : state.deliveries,
        }
      })
    }
    if (!exact) {
      const task = command?.argument.split(/\s+/)[0]
      const work = state.work.find(
        (work) =>
          work.input === task &&
          [work.route, ...(work.result_route ? [work.result_route] : [])].some((candidate) =>
            sameRoute(candidate, route),
          ),
      )
      if (!command || !["status", "stop", "steer"].includes(command.name) || !work || !owner) {
        await finish()
        return
      }
    }
    if (command && ["access", "ignore"].includes(command.name)) {
      if (!owner) {
        await finish("Only the Bot owner can manage access.")
        return
      }
      const words = command.argument.split(/\s+/)
      const list =
        command.name === "ignore"
          ? "ignored_users"
          : ({ users: "allowed_users", chats: "allowed_chats" } as const)[words.shift() as "users" | "chats"]
      const action = words.shift()
      if (!list || !["list", "add", "remove"].includes(action ?? "") || words.length !== (action === "list" ? 0 : 1)) {
        await finish("Use /access users|chats list|add|remove ID, or /ignore list|add|remove ID.")
        return
      }
      if (action === "list") {
        await finish(list + ": " + (state.access[list].join(", ") || "none") + ". Owner: " + binding.owner_id)
        return
      }
      const access = (() => {
        try {
          return accessChange(binding, state.access, list, action as "add" | "remove", words[0] ?? "")
        } catch (error) {
          return error instanceof Error ? error.message : "Invalid access change."
        }
      })()
      if (typeof access === "string") {
        await finish(access)
        return
      }
      await finish("Access updated.", (state) => withTelegramAccess(state, binding, access))
      return
    }
    const bot = Schema.decodeUnknownSync(Bot)(await this.application().bots.command({ action: "bot.read", id }))
    if (
      !permitted(binding, state, update.requester, update.group, update.chat) ||
      (bot.settings.audience === "owner" && (!owner || update.group))
    ) {
      await finish()
      return
    }
    if (update.value.stopped_message_generation) {
      const work = state.work.find(
        (work) =>
          sameRoute(work.route, route) &&
          work.draft?.id === update.value.stopped_message_generation!.draft_id &&
          work.target.conversation === bot.current?.public_id,
      )
      if (!work?.draft || work.terminal || state.control?.update === update.id) {
        await finish()
        return
      }
      const snapshot = await telegramExecution(this.application(), work)
        .recover({ signal: this.signal })
        .then(executionSnapshot)
      if (!snapshot || snapshot.terminal || snapshot.execution.run_public_id !== work.draft.run) {
        await finish()
        return
      }
      await document.change((state) => ({ ...state!, control: { update: update.id } }))
      await this.application()
        .client.workspace(work.target.workspace)
        .run(work.draft.run)
        .stop(false, { signal: this.signal })
      await finish("Stop requested for this execution.")
      return
    }
    const replies =
      update.reply === undefined
        ? []
        : [...(state.messages ?? []), ...state.deliveries].filter(
            (row) => row.message === update.reply && sameRoute(row.route, route),
          )
    const receipt = replies.at(-1)
    const reply =
      (receipt &&
        isDecision(receipt) &&
        !receipt.task &&
        state.deliveries.find(
          (row) =>
            row.kind !== "local" &&
            isDecision(row) &&
            sameRoute(row.route, receipt.route) &&
            questionID(row) === questionID(receipt) &&
            (receipt.kind === "local" ||
              (receipt.kind === row.kind && decisionText(receipt.text) === decisionText(row.text))),
        )) ||
      receipt
    if (update.reply !== undefined) {
      for (const other of Object.keys(this.settings.bots).filter((other) => other !== id)) {
        const otherState = await this.state(other).read()
        const copied = [...(otherState?.messages ?? []), ...(otherState?.deliveries ?? [])].some(
          (delivery) =>
            delivery.route.destination_bot === id &&
            delivery.message === update.reply &&
            sameRoute(delivery.route, route),
        )
        if (copied) {
          await finish(
            "This is a delivered result from another Bot. Continue in its original chat, or send a new message here for a separate request.",
          )
          return
        }
      }
    }
    if (
      !command &&
      update.reply !== undefined &&
      ((receipt &&
        isDecision(receipt) &&
        (!reply?.task || reply.kind === "local" || (!receipt.task && reply.kind !== "question"))) ||
        (!reply &&
          String(update.message?.reply_to_message?.from?.id) === identity.id &&
          /^Question \([0-9a-f]{12}\)\n/.test(update.message?.reply_to_message?.text ?? "")))
    ) {
      await finish("That request is no longer available in this chat.")
      return
    }
    const callback = update.value.callback_query?.data?.match(/^(approve|deny|answer|stop):([a-f0-9]+)$/)
    const callbackDelivery =
      callback && state.deliveries.find((row) => row.id === callback[2] && sameRoute(row.route, route))
    const burst = state.batches.some(
      (row) =>
        sameRoute(row.route, route) &&
        !row.media &&
        !row.submission &&
        !row.observe &&
        row.requester === update.requester &&
        row.ready > now,
    )
    const knownSource =
      state.work.some((row) => sameRoute(row.route, route) && row.source.includes(update.reply ?? -1)) ||
      state.batches.some(
        (row) => sameRoute(row.route, route) && row.sources.some((source) => source.message === update.reply),
      )
    if (
      !command &&
      update.reply !== undefined &&
      !reply &&
      !knownSource &&
      String(update.message?.reply_to_message?.from?.id) === identity.id
    ) {
      await finish("That Bot reply is no longer available in this chat. Send a new message for a separate request.")
      return
    }
    const addressed = !update.group || update.mentions(identity) || !!reply || knownSource || burst
    const answer = !command && reply?.kind === "question" && !!update.text
    if (command || callback || answer || update.value.stopped_message_generation) {
      const action =
        callback?.[1] ?? (update.value.stopped_message_generation ? "stop" : answer ? "answer" : command?.name)
      const argument = answer ? update.text : (command?.argument ?? "")
      if (action === "queue" && (!argument || argument === "list")) {
        if (!bot.current) {
          await finish("No conversation is open.")
          return
        }
        const target = { workspace: bot.current.workspace_public_id, conversation: bot.current.public_id }
        const chat = this.application().client.workspace(target.workspace).conversation(target.conversation)
        const result = await chat.inputs.list({ signal: this.signal }).catch(controlFailure)
        if (typeof result === "string") {
          await finish(result)
          return
        }
        const visible = result.items.filter((input) => owner || queueOwner(state, route, update.requester, input))
        const displayed: string[] = []
        const lines: string[] = []
        let length = 0

        for (const row of visible) {
          const details = [
            row.state,
            row.blocked_reason,
            backgroundInput(row.origin)
              ? "background result, read-only"
              : row.state === "steering"
                ? "cancel only"
                : null,
            row.attachments?.length ? row.attachments.length + " attachment(s)" : null,
            row.deliver_at ? "not before " + row.deliver_at : null,
          ].filter(Boolean)
          const preview = telegramPreview((row.text ?? "").replace(/\s+/g, " ").trim(), 220) || "[No text]"
          const line = lines.length + 1 + ". " + preview + " (" + details.join(", ") + ")\n   Input: " + row.public_id
          length += line.length + 1
          if (length > 11500) break

          lines.push(line)
          displayed.push(row.public_id)
        }
        const text = lines.length
          ? "Waiting requests:\n" +
            lines.join("\n") +
            "\n" +
            (displayed.length < visible.length ? "More requests are waiting.\n" : "") +
            queueUsage
          : "No requests are waiting in this conversation."

        await finish(text, (current) => ({
          ...current,
          queue_selections: {
            ...current.queue_selections,
            [queueRoute(route, update.requester)]: { target, inputs: displayed },
          },
        }))
        return
      }
      const schedule = (action === "job" && /^create(?:\s|$)/.test(argument)) || action === "remind"
      // Telegram's message date has whole-second precision. Check the receipt window against the recovery clock.
      if (
        schedule &&
        (receivedAt !== undefined || state.control?.update === update.id) &&
        update.stale(currentTime, 86400 - 1)
      ) {
        await finish(
          "The previous request may already have been accepted. Its recovery window expired. Check " +
            (action === "job" ? "/job list" : "/queue or /history") +
            " before sending it again.",
        )
        return
      }
      if (
        state.control?.update === update.id &&
        !(schedule && state.control.job) &&
        !state.control.fork &&
        !(action === "resume" && state.control.resume) &&
        action !== "new" &&
        !(action === "workspace" && state.control.workspace)
      ) {
        if (state.candidates?.some((watch) => watch.update === update.id))
          await telegramCandidates(document, this.application(), this.signal, update.id)

        await finish(
          (await document.read())?.control?.candidate_reply ??
            "The previous control may have succeeded. It was not repeated. Use /status, /history or /queue to inspect the result.",
        )
        return
      }
      if (update.value.callback_query)
        await this.api(connection)
          .call("answerCallbackQuery", { callback_query_id: update.value.callback_query.id })
          .catch(() => {})
      if (callback && !callbackDelivery) {
        await finish("This decision is no longer pending.")
        return
      }
      if (
        ![
          "help",
          "start",
          "whoami",
          "status",
          "tasks",
          "sessions",
          "variants",
          "transcript",
          "context",
          "search",
          "destinations",
          "settings",
        ].includes(action ?? "") &&
        !(
          (action === "model" && !argument) ||
          (action === "voice" && !argument) ||
          (action === "workspace" && argument === "current") ||
          ((action === "observe" || action === "mode") && (!argument || argument === "status"))
        ) &&
        !(action === "history" && (!command?.argument || /^before(?:\s|$)/.test(command.argument)))
      )
        await document.change((state) => ({
          ...(state ?? telegramState()),
          control:
            state?.control?.update === update.id
              ? state.control
              : {
                  update: update.id,
                  clock: now,
                  ...(schedule
                    ? {
                        job: {
                          target: bot.current
                            ? { workspace: bot.current.workspace_public_id, conversation: bot.current.public_id }
                            : null,
                          model: telegramRoom(state ?? telegramState(), route).model ?? null,
                        },
                      }
                    : {}),
                },
        }))
      const saved = (await document.read())!
      const response = await this.control(
        id,
        binding,
        bot,
        saved,
        update,
        action ?? "unknown",
        argument,
        callbackDelivery || reply,
        saved.control?.clock ?? now,
        answer,
      ).catch(controlFailure)
      await finish(response)
      return
    }
    if (update.unsupportedMedia) {
      if (addressed) await finish("Send text, a photo, a document, or a voice message.")
      else await finish()
      return
    }
    if (!update.text && !update.media) {
      await finish()
      return
    }
    if (!addressed && !room.observe) {
      await finish()
      return
    }
    const referenced = reply?.input
      ? state.work.find((row) => row.input === reply.input)
      : state.work.find((row) => sameRoute(row.route, route) && row.source.includes(update.reply ?? -1))
    if (referenced && !owner && referenced.requester !== update.requester && !update.mentions(identity)) {
      await finish(
        "Only this task's requester or the Bot owner can continue it. Send a new mention for your own request.",
      )
      return
    }
    if (reply && referenced && !sameRoute(referenced.route, route)) {
      await finish(
        "This is a delivered result. Use its task ID to control it or send a new message for a separate request.",
      )
      return
    }
    if (
      referenced &&
      (owner || referenced.requester === update.requester) &&
      referenced.target.conversation !== bot.current?.public_id &&
      !update.mentions(identity)
    ) {
      await finish(
        "This reply belongs to an earlier conversation. Use its task ID with /steer for active work, or resume that conversation before continuing it.",
      )
      return
    }
    const current =
      bot.current ??
      Schema.decodeUnknownSync(Selected)(
        await this.application().bots.command({
          action: "bot.current",
          id,
          key: key(id, connection, update.id, "current"),
        }),
      ).selected
    const target = { workspace: current.workspace_public_id, conversation: current.public_id }
    if (
      state.retired_sources?.some(
        (source) => source.workspace === target.workspace && source.conversation === target.conversation,
      )
    ) {
      await finish("This conversation is no longer available. Use /new or /workspace list to continue.")
      return
    }
    const speaker = await this.application().client.profile.registerIngressSpeaker(
      {
        channel_key: "telegram:" + id,
        external_id: update.requester,
        display_name: [update.user?.first_name, update.user?.last_name].filter(Boolean).join(" ") || update.requester,
      },
      { signal: this.signal },
    )
    const observedVoice = !addressed && update.media?.kind === "voice"
    const media = observedVoice ? undefined : update.media
    const quote = reply && ["answer", "participation"].includes(reply.kind) ? reply.text : undefined
    await document.change((saved) => {
      const state = saved ?? telegramState()
      if (state.batches.reduce((count, row) => count + row.sources.length, 0) >= 20)
        throw new Error("Telegram has twenty pending source messages; wait for admission or stop a queued request.")
      const room = telegramRoom(state, route)
      const previous = state.batches.at(-1)
      const batchable =
        previous &&
        !previous.submission &&
        !previous.media &&
        !media &&
        sameRoute(previous.route, route) &&
        previous.ready > now &&
        previous.requester === update.requester &&
        previous.target.conversation === target.conversation &&
        previous.target.workspace === target.workspace &&
        previous.model === room.model &&
        previous.quote === quote &&
        previous.observe === !addressed
      const source = {
        update: update.id,
        message: update.message!.message_id,
        text: observedVoice ? update.text + "\n[Voice message]" : update.text,
        date: update.message!.date ?? 0,
      }
      const ready = now + (media ? 0 : binding.input_debounce_seconds * 1000)
      const batch: TelegramBatch = batchable
        ? { ...previous, ready, sources: [...previous.sources, source] }
        : {
            id: key(id, connection, update.id, "input"),
            route,
            target,
            requester: update.requester,
            speaker: speaker.public_id,
            sources: [source],
            ready,
            ...(room.model ? { model: room.model } : {}),
            ...(quote ? { quote } : {}),
            observe: !addressed,
            ...(media ? { media } : {}),
          }
      return {
        ...telegramTrackConversations(state, route, [current]),
        consumed: { ...state.consumed, [connection]: update.id },
        batches: batchable ? [...state.batches.slice(0, -1), batch] : [...state.batches, batch],
      }
    })
    if (!bot.current && bot.settings.welcome_message)
      await document.change((state) => ({
        ...state!,
        deliveries: enqueue(state!.deliveries, {
          id: key(id, target.conversation, "welcome"),
          route,
          text: bot.settings.welcome_message!,
          kind: "notice",
          status: "pending",
        }),
      }))
  }

  async tick(connection: string, now = Date.now()) {
    for (const [id, binding] of Object.entries(this.settings.bots).filter(
      ([, row]) => row.enabled && row.connection_public_id === connection,
    )) {
      const document = this.state(id)
      await document.change((state) => {
        const current = telegramMigrateRoom(state ?? telegramState(), bindingRoute(binding))
        const retired = current.deliveries.filter(
          (row) =>
            row.status === "sent" &&
            (row.kind === "participation" ? current.participation?.candidate?.id !== row.id : !isDecision(row)),
        )
        if (!retired.length) return current
        return {
          ...current,
          deliveries: current.deliveries.filter((row) => !retired.includes(row)),
          messages: [
            ...(current.messages ?? []),
            ...retired
              .filter((row) => row.message !== undefined && (row.input || row.kind === "participation"))
              .map((row) => ({ ...row, text: "" })),
          ],
        }
      })
      await telegramJobDiscovery(document, this.application(), id, this.signal)
      const state = (await document.read()) ?? telegramState()
      for (const receipt of state.media_cancellations ?? []) {
        await this.application()
          .client.workspace(receipt.workspace)
          .inferenceRequests.cancel(receipt.inference, { signal: this.signal })
          .catch((error: unknown) => {
            if (!(error instanceof APIError && [403, 404, 409, 410].includes(error.status))) throw error
          })
        await document.change((state) => ({
          ...state!,
          media_cancellations: state!.media_cancellations?.filter(
            (row) => row.workspace !== receipt.workspace || row.inference !== receipt.inference,
          ),
        }))
      }
      for (const job of state.jobs ?? []) {
        const schedules = this.application()
          .client.workspace(job.target.workspace)
          .conversation(job.target.conversation).schedules
        let after = job.execution_after

        do {
          const page = await schedules
            .executions(job.id, { after, limit: 100 }, { signal: this.signal })
            .catch(async (error: unknown) => {
              await this.retireSource(document, job.target, error)
              return null
            })
          if (!page) break
          await recordJobExecutions(document, job, page, { after })
          after = page.next_after ?? undefined
        } while (after)
      }
      const head = state.batches[0]
      if (head && head.ready <= now) await this.admit(id, binding, document, head, now)
      await telegramCandidates(document, this.application(), this.signal)
      const unverified = new Set<string>()
      const follow = async (work: TelegramWork) => {
        await this.follow(id, binding, document, work).catch(async (error: unknown) => {
          if (this.signal.aborted) throw error
          if (
            !(error instanceof TransportError || error instanceof MalformedResponse) &&
            !(error instanceof APIError && (error.status >= 500 || [408, 429].includes(error.status)))
          )
            return this.retireSource(document, work.target, error)
          unverified.add(work.input)
        })
      }
      for (const work of ((await document.read()) ?? telegramState()).work.filter(
        (row) => !row.terminal && !row.worker,
      ))
        await follow(work)
      await telegramWorkers(document, this.application(), this.signal, (work, answerer) =>
        this.bindDestination(id, document, work, answerer),
      )
      for (const work of ((await document.read()) ?? telegramState()).work.filter((row) => row.worker && !row.terminal))
        await follow(work)
      await telegramParticipate(document, binding, this.application(), id, now, this.signal)
      const verified = await document.change((saved) => {
        const state = saved ?? telegramState()
        const terminal = new Set(state.work.filter((row) => row.terminal).map((row) => row.input))
        return retireDecisions(
          state,
          state.deliveries.filter((row) => isDecision(row) && row.input && terminal.has(row.input)),
        )
      })
      for (const delivery of verified.deliveries.filter(
        (row) =>
          row.status !== "sent" &&
          row.status !== "refused" &&
          row.status !== "uncertain" &&
          !(isDecision(row) && row.input && unverified.has(row.input)) &&
          (!row.retry || row.retry <= now),
      ))
        await this.deliver(document, delivery, now, id)
    }
    await this.progress.flush(connection, now)
  }

  private application() {
    return this.options.application()
  }

  async binding(workspace: string, conversation: string) {
    for (const [id, binding] of Object.entries(this.settings.bots)) {
      const state = await this.state(id).read()
      const work = state?.work.find(
        (work) => work.target.workspace === workspace && work.target.conversation === conversation,
      )
      if (work)
        return {
          source: "telegram",
          bot: id,
          connection: work.route.connection,
          chat: work.route.chat,
          topic: work.route.topic,
          read_only: true,
        }
      if (!binding.connection_public_id || !binding.target) continue
      const bot = Schema.decodeUnknownSync(Bot)(await this.application().bots.command({ action: "bot.read", id }))
      if (bot.current?.public_id === conversation && bot.current.workspace_public_id === workspace)
        return {
          source: "telegram",
          bot: id,
          connection: binding.connection_public_id,
          chat: binding.target.chat_id,
          topic: binding.target.topic_id,
          read_only: true,
        }
    }
  }

  private async retireSource(document: StateDocument, target: TelegramWork["target"], error: unknown) {
    if (!(error instanceof APIError) || ![403, 404].includes(error.status)) throw error
    this.progress.retire(document, target)
    const matches = (source?: TelegramWork["target"]) =>
      source?.workspace === target.workspace && source.conversation === target.conversation

    await document.change((state) => {
      const current = state ?? telegramState()
      const work = current.work.filter((row) => matches(row.target))
      const batches = current.batches.filter((row) => matches(row.target))
      const jobs = (current.jobs ?? []).filter((row) => matches(row.target))
      const notices = [...work, ...batches, ...jobs, ...current.deliveries.filter((row) => matches(row.target))]
      const deliveries = current.deliveries.filter(
        (row) =>
          !matches(row.target) ||
          (!["pending", "preparing"].includes(row.status) && !["question", "approval", "local"].includes(row.kind)),
      )
      const participation = current.participation
      const canceled = [
        ...current.deliveries.filter((row) => matches(row.target) && row.status === "preparing"),
        ...batches,
        ...(participation?.candidate && matches(participation.candidate.target) ? [participation.candidate] : []),
      ].flatMap((row) =>
        row.target && row.inference ? [{ workspace: row.target.workspace, inference: row.inference }] : [],
      )
      return {
        ...current,
        media_cancellations: [...(current.media_cancellations ?? []), ...canceled],
        work: current.work.filter((row) => !matches(row.target)),
        retired_sources: current.retired_sources?.some(matches)
          ? current.retired_sources
          : [...(current.retired_sources ?? []), target],
        batches: current.batches.filter((row) => !matches(row.target)),
        jobs: (current.jobs ?? []).filter((row) => !matches(row.target)),
        messages: [
          ...(current.messages ?? []),
          ...current.deliveries.filter((row) => matches(row.target) && isDecision(row)).flatMap(decisionReceipt),
        ],
        ...(participation && matches(participation.source?.target)
          ? {
              participation: {
                after: participation.after,
                last_attempt: participation.last_attempt,
                last_sent: participation.last_sent,
                candidate: null,
              },
            }
          : {}),
        deliveries: notices.reduce(
          (rows, source) =>
            enqueue(rows, {
              id: key(
                target.workspace,
                target.conversation,
                source.route.connection,
                source.route.chat,
                source.route.topic ?? 0,
                "retired",
              ),
              route: source.route,
              requester: source.requester,
              text: "A followed conversation is no longer readable. Its pending replies and controls were removed. Use /new or /workspace list to continue.",
              kind: "notice",
              status: "pending",
            }),
          deliveries,
        ),
      }
    })
  }

  private async bindDestination(bot: string, document: StateDocument, work: TelegramWork, answerer: string) {
    if (work.answerer) return
    const binding = this.settings.bots[answerer]
    const connected = binding?.connection_public_id
      ? this.settings.connections[binding.connection_public_id]
      : undefined
    const destination = binding && answerer !== bot ? await this.state(answerer).read() : null
    const known =
      destination &&
      [
        ...destination.work.map((row) => row.route),
        ...destination.batches.map((row) => row.route),
        ...destination.deliveries.map((row) => row.route),
      ].find(
        (route) =>
          route.connection === binding.connection_public_id &&
          route.chat === work.route.chat &&
          route.topic === work.route.topic &&
          route.group === work.route.group,
      )
    const configured = answerer !== bot && binding?.connection_public_id && binding.target
    const identity = configured ? (await this.connection(binding.connection_public_id!).read())?.identity : undefined
    const audience = configured
      ? Schema.decodeUnknownSync(Bot)(await this.application().bots.command({ action: "bot.read", id: answerer }))
          .settings.audience
      : undefined
    const available =
      configured &&
      (audience === "external" || (work.requester === binding.owner_id && !work.route.group)) &&
      binding.enabled &&
      connected?.enabled &&
      connected.token &&
      identity &&
      known &&
      destination &&
      permitted(binding, destination, work.requester, known.group, known.chat)
    const route = available ? { ...known, destination_bot: answerer, destination_owner: work.requester } : undefined
    const error = configured && !available ? "destination_unavailable" : undefined
    await document.change((state) => ({
      ...state!,
      work: state!.work.map((row) =>
        row.id === work.id
          ? { ...row, answerer, ...(route ? { result_route: route } : {}), ...(error ? { delivery_error: error } : {}) }
          : row,
      ),
      deliveries: error
        ? enqueue(state!.deliveries, {
            id: key(work.id, "destination-unavailable"),
            route: work.route,
            requester: work.requester,
            text: "The worker's Bot has no available Telegram connection for this requester and chat/topic. Its parent report remains in the source chat.",
            kind: "notice",
            status: "pending",
          })
        : state!.deliveries,
    }))
  }
  private connection(id: string) {
    const document =
      this.connections.get(id) ??
      new StoreDocument(
        this.application().client.profile.storeEntries,
        "opencode.telegram.connection",
        id,
        Schema.decodeUnknownSync(TelegramConnectionState),
      )
    this.connections.set(id, document)
    return document
  }
  private state(id: string) {
    const document =
      this.states.get(id) ??
      new StoreDocument(
        this.application().client.profile.storeEntries,
        "opencode.telegram.bot",
        id,
        Schema.decodeUnknownSync(TelegramState),
      )
    this.states.set(id, document)
    return document
  }
  private api(id: string) {
    const connection = this.settings.connections[id]
    if (!connection) throw new Error("Unknown Telegram Connection.")
    const client = this.clients.get(id) ?? new TelegramAPI(connection.token, this.signal, this.options.origin)
    this.clients.set(id, client)
    return client
  }

  private transport(id: string) {
    const transport = this.transports.get(id) ?? new TelegramTransport(this.api(id), this.connection(id))
    this.transports.set(id, transport)
    return transport
  }

  private async admit(
    id: string,
    binding: TelegramBinding,
    document: StateDocument,
    batch: TelegramBatch,
    now: number,
  ) {
    const state = (await document.read())!
    if (!batch.submission && !permitted(binding, state, batch.requester, batch.route.group, batch.route.chat)) {
      await document.change((state) => ({ ...state!, batches: state!.batches.filter((row) => row.id !== batch.id) }))
      return
    }
    const update = async (fields: Partial<TelegramBatch>) => {
      const saved = await document.change((state) => ({
        ...state!,
        batches: state!.batches.map((row) => (row.id === batch.id ? { ...row, ...fields } : row)),
      }))
      batch = saved.batches.find((row) => row.id === batch.id)!
    }
    try {
      if (now / 1000 - batch.sources[0].date >= 86399)
        throw new TelegramRefusal(
          "The admission receipt expired. Check the original conversation before sending this request again.",
        )
      if (batch.media && !batch.upload) {
        const info = Schema.decodeUnknownSync(File)(
          await this.api(batch.route.connection).call("getFile", { file_id: batch.media.file_id }),
        )
        if (Math.max(info.file_size ?? 0, batch.media.file_size ?? 0) > 20 * 1024 * 1024)
          throw new TelegramRefusal("Telegram media downloads are limited to 20 MiB.")
        const bytes = await this.api(batch.route.connection).download(info.file_path)
        const upload = await this.application().client.uploads.create(
          new Blob([bytes], { type: batch.media.content_type }),
          batch.media.filename,
          { signal: this.signal },
        )
        await update({ upload: upload.public_id })
      }
      if (batch.media?.kind === "voice" && batch.transcript === undefined) {
        if (!binding.transcription_model)
          throw new TelegramRefusal("Select a transcription model for this Telegram Bot before sending voice messages.")
        const lane = this.application().client.workspace(batch.target.workspace).inferenceRequests
        const inference = batch.inference
          ? await lane.fetch(batch.inference, { signal: this.signal })
          : (
              await lane.create(
                {
                  workload: "transcription",
                  model: { model: binding.transcription_model },
                  input: null,
                  upload_public_ids: [batch.upload!],
                },
                { idempotencyKey: batch.id + ":transcription", signal: this.signal },
              )
            ).inference_request
        await update({ inference: inference.public_id })
        if (["failed", "canceled"].includes(inference.status))
          throw new TelegramRefusal("Voice transcription did not complete. Please resend the message or type it.")
        if (inference.status !== "completed") return
        if (!inference.result?.output_text?.trim())
          throw new TelegramRefusal("No speech was recognized. Please resend the message or type it.")
        await update({ transcript: inference.result.output_text.trim() })
      }
      if (!batch.submission) {
        const text = [
          batch.quote ? "Quoted Bot reply:\n" + batch.quote : "",
          ...batch.sources.map((row) => row.text),
          batch.transcript ?? "",
        ]
          .filter(Boolean)
          .join("\n\n")
        const submission = {
          action: "bot.submit" as const,
          id,
          ...batch.target,
          key: batch.id,
          text,
          speaker: batch.speaker,
          ...(batch.model ? { model: batch.model } : {}),
          ...(batch.upload && batch.media?.kind !== "voice" ? { attachments: [batch.upload] } : {}),
          delivery: "queue" as const,
          observe: batch.observe,
        }
        await update({ submission })
      }
      const policy = await this.application().bots.capture(batch.submission!)
      const receipt = await this.application().bots.submit(batch.submission!)
      await document.change((state) => ({
        ...state!,
        ...(batch.observe && batch.route.group
          ? {
              participation: {
                after: state!.participation?.after ?? 0,
                last_attempt: state!.participation?.last_attempt ?? 0,
                last_sent: state!.participation?.last_sent ?? 0,
                ...(state!.participation?.candidate ? { candidate: state!.participation.candidate } : {}),
                source: {
                  update: batch.sources.at(-1)!.update,
                  at: now,
                  input: receipt.input.public_id,
                  requester: batch.requester,
                  speaker: batch.speaker,
                  route: batch.route,
                  target: batch.target,
                  model: policy.model!.model,
                },
              },
            }
          : {}),
        batches: state!.batches.filter((row) => row.id !== batch.id),
        work: state!.work.some((row) => row.input === receipt.input.public_id)
          ? state!.work
          : [
              ...state!.work,
              {
                id: batch.id,
                route: batch.route,
                target: batch.target,
                requester: batch.requester,
                speaker: batch.speaker,
                source: batch.sources.map((row) => row.message),
                input: receipt.input.public_id,
                voice: batch.media?.kind === "voice",
                ...(batch.observe ? { terminal: true } : {}),
              },
            ],
      }))
    } catch (error) {
      if (
        !(error instanceof TelegramRefusal) &&
        !(error instanceof APIError && error.status !== 429 && error.status < 500) &&
        !(error instanceof TelegramError && error.code !== 429 && error.code < 500)
      )
        throw error
      await document.change((state) => ({
        ...state!,
        batches: state!.batches.filter((row) => row.id !== batch.id),
        deliveries: enqueue(state!.deliveries, {
          id: key(batch.id, "refused"),
          route: batch.route,
          requester: batch.requester,
          text:
            error instanceof TelegramRefusal
              ? error.message
              : "Request not accepted: " + (error instanceof APIError ? error.status : error.code) + ".",
          kind: "notice",
          status: "pending",
        }),
      }))
    }
  }

  private async follow(id: string, binding: TelegramBinding, document: StateDocument, work: TelegramWork) {
    const execution = telegramExecution(this.application(), work)
    const snapshot = await execution.recover({ signal: this.signal }).then(executionSnapshot)
    const reconcile = (pending: TelegramDelivery[] = []) =>
      document.change((state) => reconcileDecisions(state!, work, pending))
    if (!snapshot && !execution.blocked_reason) {
      await this.application()
        .client.workspace(work.target.workspace)
        .conversation(work.target.conversation)
        .fetch({ signal: this.signal })
      await reconcile()
      return
    }
    if (snapshot) {
      const run =
        snapshot.execution.run_public_id && !snapshot.terminal
          ? await this.application()
              .client.workspace(work.target.workspace)
              .run(snapshot.execution.run_public_id)
              .fetch({ signal: this.signal })
          : undefined
      this.progress.observe(document, work, snapshot, run || undefined)
    }
    if (snapshot && JSON.stringify(work.execution) !== JSON.stringify(snapshot.execution))
      await document.change((state) => ({
        ...state!,
        work: state!.work.map((row) => (row.id === work.id ? { ...row, execution: snapshot.execution } : row)),
      }))
    if (snapshot?.terminal || execution.blocked_reason) {
      await reconcile()
      if (work.worker) {
        // The parent callback can reopen a finished occurrence for delivery to an explicit destination.
        if (work.schedule && snapshot?.terminal && !(work.canonical && work.result_route))
          await document.change((state) => ({
            ...state!,
            work: state!.work.map((row) => (row.id === work.id ? { ...row, terminal: true } : row)),
          }))
        return
      }
      if (work.candidate && snapshot) {
        const turn = await this.application()
          .client.workspace(work.target.workspace)
          .conversation(work.target.conversation)
          .turns.fetch(snapshot.execution.turn_public_id, { include_hidden: true }, { signal: this.signal })
        if (turn.active_variant?.public_id !== snapshot.execution.variant_public_id && snapshot.status === "completed")
          return
      }
      const text = snapshot?.content || execution.blocked_reason || snapshot?.failure_reason || "Reply finished."
      const artifacts =
        snapshot?.status === "completed"
          ? await publishedArtifacts(
              this.application().client,
              work.target.workspace,
              { run: snapshot.execution.run_public_id },
              this.signal,
            )
          : []
      const source = snapshot?.execution.variant_public_id
        ? { turn: snapshot.execution.turn_public_id, variant: snapshot.execution.variant_public_id, canonical: false }
        : undefined
      await document.change((state) => {
        const deliveries = telegramRender(work.result_route ? telegramExportedResult(work, text) : text).reduce(
          (rows, chunk, index) =>
            enqueue(rows, {
              id: key(work.id, "answer", index),
              route: work.result_route ?? work.route,
              requester: work.requester,
              target: work.target,
              input: work.input,
              ...chunk,
              ...(source ? { execution: source } : {}),
              kind: "answer",
              status: "pending",
            }),
          [...state!.deliveries],
        )
        const voice = telegramRoom(state!, work.route).voice
        const spoken = binding.speech_model && (voice === "all" || (voice === "voice_only" && work.voice))
        const files = artifacts.reduce(
          (rows, upload) =>
            enqueue(rows, {
              id: key(work.id, "file", upload.public_id),
              route: work.result_route ?? work.route,
              requester: work.requester,
              target: work.target,
              input: work.input,
              text: "",
              kind: "file",
              ...(source ? { execution: source } : {}),
              status: "pending",
              upload,
            }),
          deliveries,
        )
        return {
          ...state!,
          work: state!.work.map((row) => (row.id === work.id ? { ...row, terminal: true } : row)),
          deliveries: spoken
            ? telegramChunks(text, 600).reduce(
                (rows, text, index) =>
                  enqueue(rows, {
                    id: key(work.id, "voice", index),
                    route: work.result_route ?? work.route,
                    requester: work.requester,
                    target: work.target,
                    input: work.input,
                    text,
                    kind: "voice",
                    ...(source ? { execution: source } : {}),
                    status: "preparing",
                    model: binding.speech_model,
                  }),
                files,
              )
            : files,
        }
      })
      await this.application().notify("telegram.reply", {
        bot: id,
        workspace: work.target.workspace,
        conversation: work.target.conversation,
        input: work.input,
      })
      return
    }
    const run = snapshot?.execution.run_public_id
    if (!run) {
      await reconcile()
      return
    }

    const pending = (await execution.decisions({ signal: this.signal })).map((decision) => {
      const task = decision.detail.task.key
      const question = key(work.id, "decision", run, task)
      const display = telegramDecision(decision)
      return {
        id: key(question, "receipt", display.kind, display.text),
        question,
        run,
        task,
        route: work.route,
        requester: work.requester,
        target: work.target,
        input: work.input,
        ...display,
        status: "pending" as const,
      }
    })
    await reconcile(pending)
  }

  private async deliver(document: StateDocument, initial: TelegramDelivery, now: number, bot: string) {
    const loaded = (await document.read())?.deliveries.find((row) => row.id === initial.id)
    if (!loaded) return
    let delivery = loaded
    const save = async (fields: Partial<TelegramDelivery>) => {
      const state = await document.change((state) => ({
        ...state!,
        deliveries: state!.deliveries.map((row) => (row.id === delivery.id ? { ...row, ...fields } : row)),
      }))
      delivery = state.deliveries.find((row) => row.id === delivery.id)!
    }
    if (
      !this.settings.connections[delivery.route.connection]?.enabled ||
      !this.settings.connections[delivery.route.connection]?.token
    ) {
      if (delivery.route.destination_bot) await save({ status: "refused", error: "destination_unavailable" })
      return
    }
    const source = (await document.read())!
    const request = source.work.find((work) => work.input === delivery.input)
    const original = request?.route ?? delivery.route
    const reply =
      request?.source[0] && !delivery.route.destination_bot && sameRoute(original, delivery.route)
        ? { message_id: request.source[0], allow_sending_without_reply: true }
        : undefined
    const binding = this.settings.bots[bot]
    const allowed =
      (!original.group || source.access.allowed_chats.includes(original.chat)) &&
      (!delivery.route.group ||
        delivery.route.destination_bot ||
        source.access.allowed_chats.includes(delivery.route.chat))
    if (
      !allowed ||
      (!delivery.route.group &&
        !delivery.route.destination_bot &&
        delivery.route.chat !== binding.owner_id &&
        delivery.route.chat !== original.chat)
    ) {
      await save({ status: "refused", error: "destination_unavailable" })
      return
    }
    if (delivery.route.destination_bot) {
      const peer = this.settings.bots[delivery.route.destination_bot]
      const state = peer ? await this.state(delivery.route.destination_bot).read() : null
      const identity = peer?.connection_public_id
        ? (await this.connection(peer.connection_public_id).read())?.identity
        : null
      const audience = peer
        ? Schema.decodeUnknownSync(Bot)(
            await this.application().bots.command({ action: "bot.read", id: delivery.route.destination_bot }),
          ).settings.audience
        : undefined
      if (
        !peer?.enabled ||
        (audience !== "external" && (delivery.route.group || delivery.route.destination_owner !== peer.owner_id)) ||
        peer.connection_public_id !== delivery.route.connection ||
        !state ||
        !identity ||
        !permitted(peer, state, delivery.route.destination_owner!, delivery.route.group, delivery.route.chat)
      ) {
        await save({ status: "refused", error: "destination_unavailable" })
        return
      }
    }
    if (delivery.status === "sending") {
      await save({ status: "uncertain" })
      return
    }
    if (delivery.execution && delivery.target) {
      const captured = delivery.execution
      const turns = this.application()
        .client.workspace(delivery.target.workspace)
        .conversation(delivery.target.conversation).turns
      const current = await (async () => {
        const variant = captured.canonical
          ? (await turns.variant(captured.turn, captured.variant, { signal: this.signal })).variant
          : (await turns.fetch(captured.turn, { include_hidden: true }, { signal: this.signal })).active_variant
        return (
          variant?.public_id === captured.variant &&
          !variant.details_pruned_at &&
          (captured.canonical ? variant.status === "completed" : !["pending", "running"].includes(variant.status))
        )
      })().catch(async (error: unknown) => {
        if (error instanceof APIError && error.status === 410) return false
        await this.retireSource(document, delivery.target!, error)
        return null
      })
      if (current === null) return
      if (!current) {
        await save({ status: "refused", error: "source_unavailable" })
        if (delivery.inference)
          await this.application()
            .client.workspace(delivery.target.workspace)
            .inferenceRequests.cancel(delivery.inference, { signal: this.signal })
            .catch(() => {})
        return
      }
    }
    if (delivery.kind === "voice" && delivery.status === "preparing") {
      const preceding = (await document.read())!.deliveries.filter(
        (row) => row.kind === "voice" && row.input === delivery.input,
      )
      if (
        preceding
          .slice(
            0,
            preceding.findIndex((row) => row.id === delivery.id),
          )
          .some((row) => !["sent", "refused", "uncertain"].includes(row.status))
      )
        return
      const lane = this.application().client.workspace(delivery.target!.workspace).inferenceRequests
      const inference = await (
        delivery.inference
          ? lane.fetch(delivery.inference, { signal: this.signal })
          : lane
              .create(
                { workload: "speech_generation", model: { model: delivery.model! }, input: delivery.text },
                { idempotencyKey: delivery.id, signal: this.signal },
              )
              .then((response) => response.inference_request)
      ).catch(async (error: unknown) => {
        if (!(error instanceof APIError) || error.status >= 500 || error.status === 429) throw error
        await save({ status: "refused" })
        await this.mediaNotice(document, delivery, "Speech could not be generated. The text reply is still available.")
        return null
      })
      if (!inference) return
      await save({ inference: inference.public_id })
      if (
        ["failed", "canceled"].includes(inference.status) ||
        (inference.status === "completed" && !inference.result?.output_files?.length)
      ) {
        await save({ status: "refused" })
        await this.mediaNotice(document, delivery, "Speech could not be generated. The text reply is still available.")
        return
      }
      if (inference.status !== "completed") return
      const file = inference.result!.output_files![0]
      await save({
        status: "pending",
        index: file.index,
        speech: { filename: file.filename, content_type: file.content_type, byte_size: file.byte_size },
      })
    }
    const media = delivery.upload ?? delivery.speech
    if (media && media.byte_size > 50 * 1024 * 1024) {
      await save({ status: "refused", error: "media_too_large" })
      await this.mediaNotice(
        document,
        delivery,
        "This attachment exceeds Telegram's 50 MiB upload limit. The text reply is still available.",
      )
      return
    }
    const method = delivery.document
      ? "sendDocument"
      : delivery.kind === "voice"
        ? ["audio/ogg", "audio/mpeg", "audio/mp4"].includes(media?.content_type ?? "audio/ogg")
          ? "sendVoice"
          : "sendDocument"
        : delivery.kind === "file"
          ? delivery.upload?.content_type.startsWith("image/") && delivery.upload.byte_size <= 10 * 1024 * 1024
            ? "sendPhoto"
            : "sendDocument"
          : "sendMessage"
    let sending = false
    try {
      const body =
        delivery.kind === "voice" || delivery.kind === "file"
          ? await (async () => {
              const download = delivery.upload
                ? await this.application().client.uploads.bytes(delivery.upload.public_id, { signal: this.signal })
                : await this.application()
                    .client.workspace(delivery.target!.workspace)
                    .inferenceRequests.download(delivery.inference!, delivery.index!, { signal: this.signal })
              const form = new FormData()
              form.set("chat_id", delivery.route.chat)
              if (delivery.route.topic) form.set("message_thread_id", String(delivery.route.topic))
              if (reply) form.set("reply_parameters", JSON.stringify(reply))
              form.set(
                method === "sendPhoto" ? "photo" : method === "sendVoice" ? "voice" : "document",
                new Blob([await telegramBytes(new Response(download.body), 50 * 1024 * 1024)], {
                  type: media?.content_type ?? download.contentType ?? "audio/ogg",
                }),
                media?.filename ?? "reply.ogg",
              )
              return form
            })()
          : {
              chat_id: delivery.route.chat,
              ...(delivery.route.topic ? { message_thread_id: delivery.route.topic } : {}),
              ...(reply ? { reply_parameters: reply } : {}),
              text: delivery.html && !delivery.plain ? delivery.html : delivery.text,
              ...(delivery.html && !delivery.plain ? { parse_mode: "HTML" } : {}),
              ...(delivery.kind === "approval"
                ? {
                    reply_markup: {
                      inline_keyboard: [
                        [
                          { text: "Approve once", callback_data: "approve:" + delivery.id },
                          { text: "Deny", callback_data: "deny:" + delivery.id },
                        ],
                      ],
                    },
                  }
                : {}),
            }
      const sent = await this.transport(delivery.route.connection).send(delivery.route, now, async (api) => {
        await save({ status: "sending" })
        sending = true
        return Schema.decodeUnknownSync(Sent)(await api.call(method, body))
      })
      if (sent) await save({ status: "sent", message: sent.message_id })
    } catch (error) {
      if (this.signal.aborted) throw error
      await save(
        error instanceof TelegramError && error.retryAfter !== undefined
          ? { status: "pending", retry: now + error.retryAfter * 1000 }
          : error instanceof TelegramError && error.code === 400 && ["sendPhoto", "sendVoice"].includes(method)
            ? { status: "pending", document: true }
            : error instanceof TelegramError && error.code === 400 && delivery.html && !delivery.plain
              ? { status: "pending", plain: true }
              : error instanceof TelegramError && error.code >= 500
                ? { status: "pending", retry: now + 10000 }
                : error instanceof TelegramError
                  ? { status: "refused" }
                  : sending || error instanceof TelegramUncertain
                    ? { status: "uncertain" }
                    : error instanceof TransportError ||
                        (error instanceof APIError && (error.status === 429 || error.status >= 500))
                      ? { status: "pending", retry: now + 3000 }
                      : { status: "refused" },
      )
      if ((delivery.kind === "voice" || delivery.kind === "file") && delivery.status === "refused")
        await this.mediaNotice(
          document,
          delivery,
          "An attachment could not be delivered. The text reply is still available.",
        )
    }
  }

  private async mediaNotice(document: StateDocument, delivery: TelegramDelivery, text: string) {
    await document.change((state) => ({
      ...state!,
      deliveries: enqueue(state!.deliveries, {
        id: key(delivery.id, "media-unavailable"),
        route: delivery.route,
        text,
        kind: "notice",
        status: "pending",
      }),
    }))
  }

  private async control(
    id: string,
    binding: TelegramBinding,
    bot: typeof Bot.Type,
    state: TelegramState,
    update: TelegramUpdate,
    action: string,
    argument: string,
    reply: TelegramDelivery | undefined,
    now: number,
    plainAnswer = false,
  ) {
    const document = this.state(id)
    const owner = binding.owner_id === update.requester
    const keyValue = key(id, update.id, action)
    const route = {
      connection: binding.connection_public_id!,
      chat: update.chat,
      topic: update.topic,
      group: update.group,
    }
    const room = telegramRoom(state, route)
    if (!owner && ["model", "voice", "workspace"].includes(action)) return "Only the Bot owner can manage this setting."
    if ((action === "observe" || action === "mode") && !update.group)
      return (action === "observe" ? "Observe" : "Mode") + " is only available in groups."
    if (action === "settings")
      return (
        "Mode: " +
        (room.mode ?? "assistant") +
        "; observe: " +
        (room.observe ? "on" : "off") +
        "; voice: " +
        room.voice +
        "; model: " +
        (room.model ?? "Bot preset default") +
        "; new-message age limit: " +
        binding.stale_after +
        " seconds."
      )
    if (action === "observe" && (!argument || argument === "status"))
      return "Observation is " + (room.observe ? "on" : "off") + " for " + update.chat + ":" + (update.topic ?? 0) + "."
    if (action === "mode" && (!argument || argument === "status"))
      return (
        "Mode: " +
        (room.mode ?? "assistant") +
        (room.observe ? "." : "; observation is off, so active participation is paused.")
      )
    if (action === "model" && !argument)
      return (
        "Available models:\n" +
        (await this.application().client.models.list({ workload: "text_generation" }, { signal: this.signal }))
          .map((row) => row.ref)
          .join("\n") +
        "\nUse /model provider/model."
      )
    if (action === "voice" && !argument) return "Voice replies: " + room.voice + ". Text replies are always kept."
    if (action === "workspace" && argument === "current") {
      const application = this.application()
      const workspaceID =
        bot.current?.workspace_public_id ??
        bot.settings.home_workspace_public_id ??
        (id === personalBot ? application.identity.workspace : undefined)
      if (!workspaceID) return "Current workspace: Not selected."
      const workspace = await application.client.workspaces
        .fetch(workspaceID, { signal: this.signal })
        .catch((error: unknown) => {
          if (!(error instanceof APIError) || ![403, 404, 410].includes(error.status)) throw error
        })
      return (
        "Current workspace: " +
        (workspace?.state === "active" ? workspace.name + " · " + workspaceID : "Unavailable (" + workspaceID + ")") +
        "."
      )
    }
    if (["side", "btw"].includes(action))
      return "Side conversations are not available in Telegram. Continue in this chat or use /new."
    if (argument && ["tasks", "whoami", "settings", "help", "start"].includes(action))
      return "Use /" + action + " without arguments."
    if (action === "whoami")
      return "User " + update.requester + "; chat " + update.chat + "; topic " + (update.topic ?? "none") + "."
    if (["help", "start"].includes(action)) return telegramHelp
    if (action === "status" && argument) {
      const work = state.work.find((row) => row.input === argument)
      if (!work || (!owner && work.requester !== update.requester)) return "Unknown or unavailable task ID."
      const lines = ["Task " + work.input, "Conversation " + work.target.conversation]
      if (work.schedule) lines.push("Scheduled job: " + work.schedule)
      if (work.schedule && work.terminal && !work.execution) return [...lines, "Input: canceled"].join("\n")

      const execution = telegramExecution(this.application(), work)
      const snapshot = await execution.recover({ signal: this.signal }).then(executionSnapshot)
      return [...lines, snapshot?.status ?? execution.blocked_reason ?? "Waiting for materialization"].join("\n")
    }
    if (action === "status") {
      const issues = state.deliveries.filter(
        (row) =>
          sameRoute(row.route, route) &&
          (owner || row.requester === update.requester) &&
          (row.status === "uncertain" || row.status === "refused"),
      ).length
      if (!bot.current) return "Status: idle\nNo conversation is open.\nDelivery issues: " + issues + "."

      const workspace = bot.current.workspace_public_id
      const conversation = bot.current.public_id
      const scope = this.application().client.workspace(workspace)
      const chat = scope.conversation(conversation)
      const options = { signal: this.signal }
      const [info, inbox, space] = await Promise.all([
        chat.fetch(options),
        chat.inputs.list(options),
        scope.fetch(options),
      ])
      const inputs = inbox.items.filter((input) => owner || queueOwner(state, route, update.requester, input))
      const work = state.work.filter(
        (row) =>
          sameRoute(row.route, route) &&
          row.target.workspace === workspace &&
          row.target.conversation === conversation &&
          (owner || row.requester === update.requester),
      )
      const variant = info.active_turn_public_id
        ? (await chat.turns.variants(info.active_turn_public_id, options)).items.find((row) => row.active)
        : undefined
      const run = variant?.run_public_id ? await scope.run(variant.run_public_id).fetch(options) : undefined
      const blocked = inputs.some((row) => row.state === "blocked" && row.blocked_reason !== "run_held")
      const pending = run?.tasks.filter((task) => task.status === "awaiting_input" || task.status === "needs_approval")

      return [
        "Conversation: " + conversation + (info.title ? " · " + telegramPreview(info.title, 120) : ""),
        "Workspace: " + telegramPreview(space.name, 100) + " (" + workspace + ")",
        "Next request model: " + (room.model ?? bot.configuration?.default_model ?? "Bot preset default"),
        "Status: " + (blocked ? "blocked" : (run?.status ?? variant?.status ?? "idle")),
        "Current action: " +
          (blocked ? "Queued input needs attention in OpenCode" : run ? telegramAction(run) : "Waiting for work"),
        "Queued: " + inputs.filter((row) => row.delivery_mode === "queue").length,
        "Steering updates: " + inputs.filter((row) => row.delivery_mode === "steer").length,
        "Blocked: " + inputs.filter((row) => row.state === "blocked").length,
        "Pending decisions: " + (pending?.length ?? 0),
        ...(work.length ? ["Recent task IDs:", ...work.slice(-10).map((row) => row.input)] : []),
        "Delivery issues: " + issues + ".",
        "Use /queue to view or change waiting requests.",
      ].join("\n")
    }
    if (action === "destinations") {
      if (argument) return "Use /destinations."
      if (!owner) return "Only the Bot owner can manage result destinations."
      return (
        [
          ...new Set(
            state.work
              .flatMap((row) => [row.route, ...(row.result_route ? [row.result_route] : [])])
              .filter(
                (route) =>
                  route.connection === binding.connection_public_id &&
                  (route.group ? state.access.allowed_chats.includes(route.chat) : route.chat === binding.owner_id),
              )
              .map((route) => route.chat + ":" + (route.topic ?? 0)),
          ),
        ].join("\n") || "No admitted destinations are known."
      )
    }
    if (action === "deliver") {
      if (!owner) return "Only the Bot owner can manage result destinations."
      const [input, destination, extra] = argument.split(/\s+/)
      if (!input || !destination || extra) return "Use /deliver TASK_ID with an exact destination from /destinations."
      const work = state.work.find((row) => row.input === input)
      const route = state.work
        .flatMap((row) => [row.route, ...(row.result_route ? [row.result_route] : [])])
        .find(
          (route) =>
            route.chat + ":" + (route.topic ?? 0) === destination &&
            route.connection === binding.connection_public_id &&
            (route.group ? state.access.allowed_chats.includes(route.chat) : route.chat === binding.owner_id),
        )
      if (!work || !route) return "Use /deliver TASK_ID with an exact destination from /destinations."
      if (work.report)
        return "Parent reports retain their original destination. Select the independent worker's task ID to export its own result."
      const snapshot = await telegramExecution(this.application(), work)
        .recover({ signal: this.signal })
        .then(executionSnapshot)
      const files =
        snapshot?.status === "completed"
          ? await publishedArtifacts(
              this.application().client,
              work.target.workspace,
              { run: snapshot.execution.run_public_id },
              this.signal,
            )
          : []
      const copies: TelegramDelivery[] =
        snapshot?.status === "completed"
          ? [
              ...telegramRender(telegramExportedResult(work, snapshot.content ?? "")).map(
                (chunk, index): TelegramDelivery => ({
                  id: key(work.id, snapshot.execution.variant_public_id ?? "", destination, "text", index),
                  route,
                  target: work.target,
                  requester: work.requester,
                  input: work.input,
                  ...chunk,
                  execution: {
                    turn: snapshot.execution.turn_public_id,
                    variant: snapshot.execution.variant_public_id!,
                    canonical: !!work.worker,
                  },
                  kind: "answer",
                  status: "pending",
                }),
              ),
              ...files.map(
                (upload): TelegramDelivery => ({
                  id: key(work.id, snapshot.execution.variant_public_id ?? "", destination, upload.public_id),
                  route,
                  target: work.target,
                  requester: work.requester,
                  input: work.input,
                  text: "",
                  upload,
                  execution: {
                    turn: snapshot.execution.turn_public_id,
                    variant: snapshot.execution.variant_public_id!,
                    canonical: !!work.worker,
                  },
                  kind: "file",
                  status: "pending",
                }),
              ),
            ]
          : []
      await document.change((state) => ({
        ...state!,
        work: state!.work.map((row) => (row.input === input ? { ...row, result_route: route } : row)),
        deliveries: copies
          .filter((copy) => !state!.messages?.some((message) => message.id === copy.id))
          .reduce((rows, delivery) => enqueue(rows, delivery), [...state!.deliveries]),
      }))
      return "Future task results will use " + destination + ". The latest completed result was queued there once."
    }
    if (action === "tasks")
      return (
        state.work
          .filter((row) => !row.terminal && (owner || row.requester === update.requester))
          .map((row) => row.input + " · " + row.target.conversation)
          .join("\n") || "No active requests."
      )
    if (action === "queue") {
      if (!bot.current) return "No conversation is open."
      if (update.media || update.unsupportedMedia) return "Queue controls accept text only."

      const match = /^(edit|cancel|reschedule)\s+([1-9][0-9]{0,9})(?:\s+([\s\S]+))?$/.exec(argument)
      if (!match || (match[1] === "cancel" ? match[3] !== undefined : !match[3]?.trim())) return queueUsage
      const timing =
        match[1] !== "reschedule"
          ? {}
          : match[3] === "now"
            ? { deliver_in: "0s" }
            : { deliver_at: scheduleTime(match[3], now) }
      const selection = state.queue_selections?.[queueRoute(route, update.requester)]
      if (
        !selection ||
        selection.target.workspace !== bot.current.workspace_public_id ||
        selection.target.conversation !== bot.current.public_id
      )
        return "Use /queue to list this conversation's waiting requests first."

      const id = selection.inputs[Number(match[2]) - 1]
      if (!id) return "That number is outside the most recent list. Use /queue to refresh it."

      const chat = this.application()
        .client.workspace(selection.target.workspace)
        .conversation(selection.target.conversation)
      const options = { signal: this.signal }
      const selected = (await chat.inputs.list(options)).items.find((row) => row.public_id === id)
      if (!selected || !["pending", "blocked", "steering"].includes(selected.state))
        return "That request is no longer waiting. Use /queue to refresh the list."
      if (backgroundInput(selected.origin)) return "Background result messages are read-only."
      if (!owner && !queueOwner(state, route, update.requester, selected))
        return "Only this request's sender or the Bot owner can edit or cancel it."
      if (match[1] === "cancel") {
        await chat.inputs.delete(selected.public_id, options)
        return "Waiting request " + match[2] + " canceled."
      }
      if (selected.state === "steering")
        return "That instruction is waiting for the next model step. Use /queue cancel " + match[2] + " to cancel it."

      const row = await chat.inputs.update(
        selected.public_id,
        { expected_lock_version: selected.lock_version, ...(match[1] === "edit" ? { text: match[3] } : timing) },
        options,
      )
      if (match[1] === "edit") return "Waiting request " + match[2] + " updated."
      return (
        "Waiting request " + match[2] + " rescheduled" + (row.deliver_at ? " for " + row.deliver_at : " for now") + "."
      )
    }
    if (action === "job" || action === "remind") {
      if (update.media || update.unsupportedMedia) return "/job and /remind accept text only."
      if (action === "remind" && !/^(in|at)\s+\S+\s+\S/.test(argument))
        return "Use /remind in DURATION TEXT or /remind at TIME TEXT."
      const job = parseJob(action === "remind" ? "create once " + argument : argument, now)
      const jobID = job.id
      const trackedJob = jobID
        ? state.jobs?.find(
            (row) =>
              row.id === jobID &&
              sameRoute(row.route, {
                connection: binding.connection_public_id!,
                chat: update.chat,
                topic: update.topic,
                group: update.group,
              }),
          )
        : undefined
      if (jobID && (!trackedJob || (!owner && trackedJob.requester !== update.requester)))
        return "That scheduled job is not available to you in this chat/topic. Use /job list."
      const frozen = state.control?.job
      let target = trackedJob?.target ?? frozen?.target
      if (!target && frozen && job.create) {
        const opened = Schema.decodeUnknownSync(Selected)(
          await this.application().bots.command({ action: "bot.current", id, key: keyValue + ":current" }),
        ).selected
        const selected = { workspace: opened.workspace_public_id, conversation: opened.public_id }
        await document.change((current) => ({
          ...current!,
          control: { ...current!.control!, job: { ...current!.control!.job!, target: selected } },
        }))
        target = selected
      }
      target ??= bot.current
        ? { workspace: bot.current.workspace_public_id, conversation: bot.current.public_id }
        : undefined
      if (!target) return "Send a message to open a conversation first."
      const speaker = await this.application().client.profile.registerIngressSpeaker(
        {
          channel_key: "telegram:" + id,
          external_id: update.requester,
          display_name: update.user?.first_name ?? update.requester,
        },
        { signal: this.signal },
      )
      const route = {
        connection: binding.connection_public_id!,
        chat: update.chat,
        topic: update.topic,
        group: update.group,
      }
      if (action === "remind" && job.create?.rule.kind === "once") {
        const submission = {
          action: "bot.submit" as const,
          id,
          ...target,
          key: keyValue,
          text: "Please remind me now: " + job.create.prompt,
          speaker: speaker.public_id,
          delivery: "queue" as const,
          deliver_at: job.create.rule.run_at,
          ...(frozen?.model ? { model: frozen.model } : {}),
        }
        await document.change((state) => ({
          ...state!,
          batches: state!.batches.some((row) => row.id === keyValue)
            ? state!.batches
            : [
                ...state!.batches,
                {
                  id: keyValue,
                  route,
                  target,
                  requester: update.requester,
                  speaker: speaker.public_id,
                  sources: [
                    {
                      update: update.id,
                      message: update.message!.message_id,
                      text: submission.text,
                      date: update.message!.date ?? Math.floor(now / 1000),
                    },
                  ],
                  ready: now,
                  observe: false,
                  submission,
                },
              ],
        }))
        return "Reminder queued for " + submission.deliver_at + "."
      }
      const result = await telegramJob(job, {
        application: this.application(),
        bot: id,
        ...target,
        speaker: speaker.public_id,
        owner: owner || (!!trackedJob && trackedJob.requester === update.requester) || !!job.create,
        key: keyValue,
        signal: this.signal,
        model: frozen ? (frozen.model ?? undefined) : room.model,
      })
      if (result.executions && trackedJob) await recordJobExecutions(document, trackedJob, result.executions)
      if (result.schedule)
        await document.change((state) => ({
          ...state!,
          jobs: (state!.jobs ?? []).some((row) => row.id === result.schedule)
            ? state!.jobs
            : [
                ...(state!.jobs ?? []),
                { id: result.schedule!, route, target, requester: update.requester, speaker: speaker.public_id },
              ],
        }))
      return result.text
    }
    if (["steer", "task", "transcript"].includes(action)) {
      const words = argument.split(/\s+/).filter(Boolean)
      const operation = action === "task" ? words.shift() : undefined
      const named =
        words[0] && (state.work.some((work) => work.input === words[0]) || /^[0-9a-f-]{32,36}$/.test(words[0]))
          ? words.shift()
          : undefined
      const work = named
        ? state.work.find((row) => row.input === named)
        : reply?.input
          ? state.work.find((row) => row.input === reply.input)
          : update.reply !== undefined
            ? state.work.find((row) => sameRoute(row.route, route) && row.source.includes(update.reply!))
            : state.work.findLast((row) => !row.schedule && row.requester === update.requester)
      if (!work || (!owner && work.requester !== update.requester))
        return "Unknown or unavailable task. Reply to your request or supply its task ID."
      const scope = this.application().client.workspace(work.target.workspace)
      const chat = scope.conversation(work.target.conversation)
      const snapshot = await telegramExecution(this.application(), work)
        .recover({ signal: this.signal })
        .then(executionSnapshot)
      const run = snapshot?.execution.run_public_id
      if (!run) return "This task has not started. Use /queue for waiting requests."
      if (action === "transcript") {
        const query: { prefix?: string; before?: string } = {}
        for (let index = 0; index < words.length; index += 2) {
          const value = words[index + 1]
          if (value && words[index] === "branch" && query.prefix === undefined) query.prefix = value
          else if (value && words[index] === "before" && query.before === undefined) query.before = value
          else return "Use /transcript [TASK_ID] [branch PREFIX] [before CURSOR]."
        }
        return JSON.stringify(await scope.run(run).transcript(query, { signal: this.signal }), null, 2)
      }
      if (action === "steer") {
        if (snapshot.terminal || !words.length) return "Steer needs instruction text and an active original execution."
        await chat.inputs.create(
          {
            kind: "direct_reply",
            text: words.join(" "),
            speaker_public_id: work.speaker,
            delivery_mode: "steer",
            expected_steering_run_public_id: run,
          },
          { idempotencyKey: keyValue, signal: this.signal },
        )
        return "Steering submitted to the original execution."
      }
      if (words.length > (operation === "retry" || operation === "abandon" ? 1 : 0))
        return "Use /task pause|resume|retry|abandon [TASK_ID] [TASK_KEY]."
      if (operation === "pause") await scope.run(run).pause(false, { signal: this.signal })
      else if (operation === "resume") await scope.run(run).resume({ signal: this.signal })
      else if (operation === "retry" || operation === "abandon") {
        const execution = scope.run(run)
        const task = execution.task(words[0] ?? repairTaskKey(await execution.fetch({ signal: this.signal })))

        if (operation === "retry") await task.retry(undefined, { signal: this.signal })
        else await task.abandon({ signal: this.signal })
      } else return "Use /task pause|resume|retry|abandon [TASK_ID] [TASK_KEY]."
      return "Task " + operation + " accepted."
    }
    if (["approve", "deny", "answer"].includes(action)) {
      const callback = Boolean(update.value.callback_query)
      const explicit =
        !callback && !plainAnswer && argument
          ? action !== "answer" || !reply
            ? /^([^\s]+)(?:\s+([\s\S]*))?$/.exec(argument)
            : /^([0-9a-f]{12}|[0-9a-f]{32})(?:\s+([\s\S]*))?$/.exec(argument)
          : null
      const choices = state.deliveries.filter(
        (row) =>
          row.kind === (action === "answer" ? "question" : "approval") &&
          sameRoute(row.route, route) &&
          row.run &&
          (row.status === "sent" || row.id === reply?.id || (explicit && row.status === "uncertain")) &&
          (owner || row.requester === update.requester),
      )
      const matches = explicit
        ? choices.filter((row) => {
            const id = decisionCommandID(row)
            return explicit[1] === id || explicit[1] === id.slice(0, 12)
          })
        : choices
      const selected =
        explicit && matches.length !== 1
          ? undefined
          : reply
            ? matches.find((row) => row.id === reply.id && row.task === reply.task)
            : update.reply === undefined && matches.length === 1
              ? matches[0]
              : undefined
      const content = explicit ? explicit[2] : argument
      if (action !== "answer" && explicit?.[2]) return "Use /" + action + " ID."
      if (!selected?.input || !selected.target || !selected.task || (!owner && selected.requester !== update.requester))
        return "Reply to your specific pending request with the decision."
      const work = state.work.find((work) => work.input === selected.input)
      if (!work || work.terminal) return "The original request is no longer available."
      const execution = telegramExecution(this.application(), work)
      const snapshot = await execution.recover({ signal: this.signal })
      if (snapshot?.execution.run_public_id !== selected.run) return "This decision is no longer pending."
      const decision = (await execution.decisions({ signal: this.signal })).find(
        (row) => row.detail.task.key === selected.task,
      )
      if (!decision) return "This decision is no longer pending."
      const current = telegramDecision(decision)
      if (current.kind !== selected.kind || current.text !== decisionText(selected.text))
        return "This decision is no longer pending."
      if (decision.kind === "approval" && !owner) return "Only the Bot owner can approve or deny tool requests."
      if (decision.kind === "approval" && action === "approve") await decision.task.approve({ signal: this.signal })
      else if (decision.kind === "approval" && action === "deny")
        await decision.task.deny(undefined, { signal: this.signal })
      else if (decision.kind === "ask" && action === "answer" && content)
        await decision.task.resolve({ content }, { signal: this.signal })
      else return "Use /approve or /deny for an approval, or /answer followed by text for a question."
      await document.change((state) => ({
        ...state!,
        deliveries: state!.deliveries.filter((row) => row.id !== selected.id),
        messages: [...(state!.messages ?? []), ...decisionReceipt(selected)],
      }))
      return "Decision submitted."
    }
    if (action === "stop") {
      const source =
        update.reply &&
        state.batches.find(
          (row) =>
            row.sources.some((source) => source.message === update.reply) &&
            (owner || row.requester === update.requester),
        )
      if (source) {
        if (source.submission) return "Admission has started; reconcile the accepted request before stopping it."
        await document.change((state) => ({
          ...state!,
          batches: state!.batches.flatMap((row) =>
            row.id !== source.id
              ? [row]
              : row.sources.length === 1
                ? []
                : [{ ...row, sources: row.sources.filter((source) => source.message !== update.reply) }],
          ),
        }))
        if (source.inference)
          await this.application()
            .client.workspace(source.target.workspace)
            .inferenceRequests.cancel(source.inference, { signal: this.signal })
        return "Removed the queued source message."
      }
      const choices = state.work.filter(
        (row) =>
          (argument || reply || update.reply || (!row.terminal && !row.schedule)) &&
          (owner || row.requester === update.requester),
      )
      const work = argument
        ? choices.find((row) => row.input === argument)
        : reply?.input
          ? choices.find((row) => row.input === reply.input)
          : update.reply
            ? choices.find((row) => row.source.includes(update.reply!))
            : choices.length === 1
              ? choices[0]
              : undefined
      if (!work) return choices.length ? "Reply to a specific request to stop its work." : "No active request to stop."
      if (work.schedule && work.terminal && !work.execution) return "This task's input is already canceled."

      const chat = this.application().client.workspace(work.target.workspace).conversation(work.target.conversation)
      const execution = telegramExecution(this.application(), work)
      const snapshot = await execution.recover({ signal: this.signal }).then(executionSnapshot)
      if (snapshot?.execution.run_public_id)
        await this.application()
          .client.workspace(work.target.workspace)
          .run(snapshot.execution.run_public_id)
          .stop(false, { signal: this.signal })
      else await chat.inputs.delete(work.input, { signal: this.signal })
      return "Stop requested; completion is observed separately."
    }
    const conversationResult = await telegramConversationCommand(action, argument, {
      application: this.application(),
      bot: id,
      current: bot.current,
      owner,
      key: keyValue,
      signal: this.signal,
      model: room.model,
      tracking: {
        document,
        update: update.id,
        message: update.message?.message_id,
        route: {
          connection: binding.connection_public_id!,
          chat: update.chat,
          topic: update.topic,
          group: update.group,
        },
        requester: update.requester,
        speaker: async () => {
          const speaker = await this.application().client.profile.registerIngressSpeaker(
            {
              channel_key: "telegram:" + id,
              external_id: update.requester,
              display_name: update.user?.first_name ?? update.requester,
            },
            { signal: this.signal },
          )

          return speaker.public_id
        },
      },
    })
    if (conversationResult !== undefined) return conversationResult
    if (action === "memory") return this.memory(id, bot, update, argument)
    if (!owner) return "Only the Bot owner can change shared conversation settings."
    if (action === "observe") {
      if (!["on", "off"].includes(argument)) return "Use /observe on|off."
      if (argument === "on") {
        const api = this.api(route.connection)
        const physical = Schema.decodeUnknownSync(Identity)(await api.call("getMe", {}))
        if (!physical.can_read_all_group_messages) {
          const member = Schema.decodeUnknownSync(ChatMembership)(
            await api.call("getChatMember", { chat_id: route.chat, user_id: physical.id }),
          )
          if (member.status !== "administrator" && member.status !== "creator")
            return "Telegram is hiding background messages. Make this bot a group administrator or disable Group Privacy in BotFather, then remove and re-add the bot and try again."
        }
      }
      await document.change((state) => telegramRoomChange(state!, route, { observe: argument === "on" }))
      return "Group observation: " + argument + "."
    }
    if (action === "mode") {
      if (argument !== "assistant" && argument !== "active") return "Use /mode assistant|active."
      await document.change((state) => telegramRoomChange(state!, route, { mode: argument }))
      return "Group participation: " + argument + "."
    }
    if (action === "new") {
      const receipt = Schema.decodeUnknownSync(Selected)(
        await this.application().bots.command({ action: "bot.new", id, key: keyValue }),
      )
      await document.change((state) => telegramSessionSwitch(state!, route, [bot.current, receipt.selected]))
      return "Current conversation: " + receipt.selected.public_id + "."
    }
    if (action === "history")
      return JSON.stringify(await this.application().bots.command({ action: "bot.history", id })).slice(0, 4000)
    if (action === "model") {
      const models = await this.application().client.models.list(
        { workload: "text_generation" },
        { signal: this.signal },
      )
      if (!models.some((row) => row.ref === argument))
        return "That model is not available. Use /model to list the available models."
      await document.change((state) => telegramRoomChange(state!, route, { model: argument }))
      return "Model set to " + argument + " for new requests."
    }
    if (action === "voice") {
      if (argument !== "off" && argument !== "voice_only" && argument !== "all") return "Use /voice off|voice_only|all."
      if (argument !== "off" && !binding.speech_model) return "Spoken replies need a Telegram speech_model."
      await document.change((state) => telegramRoomChange(state!, route, { voice: argument }))
      return "Voice replies: " + argument + "."
    }
    if (action === "workspace") {
      const [operation, ...words] = argument.split(/\s+/)
      const value = words.join(" ")
      const frozen = state.control?.update === update.id ? state.control.workspace : undefined

      if (frozen) return this.switchWorkspace(document, route, id, keyValue, bot.current, frozen)

      const choices = []
      let after: string | undefined
      do {
        const page = await this.application().client.workspaces.list({ after }, { signal: this.signal })
        choices.push(...page.items)
        after = page.next_after ?? undefined
      } while (after)
      if (!operation || operation === "list")
        return (
          "Current workspace: " +
          (bot.current?.workspace_public_id ?? "none") +
          "\n" +
          choices.map((row) => row.name + " · " + row.public_id).join("\n") +
          "\nUse /workspace use ID or /workspace create NAME."
        )
      if (!["use", "create"].includes(operation) || !value)
        return "Use /workspace list, /workspace current, /workspace use ID or /workspace create NAME."
      const matches = choices.filter((row) => row.public_id === value || row.name === value)
      if (operation === "use" && matches.length !== 1)
        return matches.length
          ? "Several workspaces have that name. Use a public ID from /workspace list."
          : "That workspace is not available. Use /workspace list."
      const selected =
        operation === "create"
          ? (
              await this.application().client.workspaces.create(
                { name: value },
                { idempotencyKey: keyValue + ":workspace", signal: this.signal },
              )
            ).workspace.public_id
          : matches[0].public_id
      await document.change((state) => ({
        ...state!,
        control: { ...state!.control, update: update.id, workspace: selected },
      }))
      return this.switchWorkspace(document, route, id, keyValue, bot.current, selected)
    }
    if (action === "compact" && bot.current) {
      await this.application()
        .client.workspace(bot.current.workspace_public_id)
        .conversation(bot.current.public_id)
        .compact(undefined, { signal: this.signal })
      return "Compaction requested."
    }
    void now
    return "Unknown command. Use /help."
  }

  private async switchWorkspace(
    document: StateDocument,
    route: TelegramDelivery["route"],
    bot: string,
    key: string,
    current: typeof Bot.Type.current,
    workspace: string,
  ) {
    const receipt = Schema.decodeUnknownSync(Selected)(
      await this.application().bots.command(
        { action: "bot.workspace", id: bot, key, workspace },
        { signal: this.signal },
      ),
    )
    await document.change((state) => telegramSessionSwitch(state!, route, [current, receipt.selected]))
    return "Home Workspace selected and a new current conversation opened."
  }

  private async memory(id: string, bot: typeof Bot.Type, update: TelegramUpdate, argument: string) {
    if (!bot.current) return "Send a message to open a conversation before using /memory."
    const speaker = await this.application().client.profile.registerIngressSpeaker(
      {
        channel_key: "telegram:" + id,
        external_id: update.requester,
        display_name: update.user?.first_name ?? update.requester,
      },
      { signal: this.signal },
    )
    const result = await conversationMemory(
      this.application().client,
      {
        workspace: bot.current.workspace_public_id,
        conversation: bot.current.public_id,
        speaker: speaker.public_id,
        command: argument,
      },
      this.signal,
    )
    return result.text
  }
}

function key(...parts: (string | number)[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)
}
function bindingRoute(binding: TelegramBinding) {
  return { connection: binding.connection_public_id!, chat: binding.target!.chat_id, topic: binding.target!.topic_id }
}

function sameRoute(a: TelegramDelivery["route"], b: TelegramDelivery["route"]) {
  return a.connection === b.connection && a.chat === b.chat && a.topic === b.topic
}
function queueRoute(route: TelegramDelivery["route"], requester: string) {
  return JSON.stringify([route.connection, route.chat, route.topic, requester])
}

function controlFailure(error: unknown) {
  if (
    error instanceof TransportError ||
    error instanceof MalformedResponse ||
    (error instanceof APIError && (error.status >= 500 || [408, 429].includes(error.status)))
  )
    throw error
  return error instanceof APIError
    ? "Command refused: " + error.status + "."
    : error instanceof Error
      ? error.message
      : "Command unavailable."
}

function backgroundInput(origin: string) {
  return origin === "task_result" || origin === "child"
}

function queueOwner(state: TelegramState, route: TelegramDelivery["route"], requester: string, input: Input) {
  return state.work.some(
    (row) =>
      row.requester === requester &&
      sameRoute(row.route, route) &&
      (row.input === input.public_id ||
        (input.delivery_mode === "steer" &&
          "speaker_public_id" in input.speaker &&
          row.speaker === input.speaker.speaker_public_id &&
          input.expected_steering_run_public_id !== null &&
          (row.execution?.run_public_id ?? row.draft?.run) === input.expected_steering_run_public_id)),
  )
}
function telegramDecision(decision: ExecutionDecision) {
  const detail = decision.detail
  if (detail.fields) return { kind: "local" as const, text: "Review and answer this structured request in OpenCode." }

  const task = detail.task
  const target = task.target
  const question =
    decision.kind === "ask"
      ? (detail.prompt ?? "Answer requested")
      : [
          "Approve " + (task.tool_alias || task.tool_name) + "?",
          ...(target?.kind === "mcp"
            ? [
                "MCP connection: " +
                  (target.display_name && target.connection_public_id
                    ? target.display_name + " (" + target.connection_public_id + ")"
                    : target.display_name || target.connection_public_id || "Unknown"),
                ...(target.account_label ? ["Account: " + target.account_label] : []),
                "Remote tool: " + (target.tool_name || task.tool_name),
              ]
            : []),
          JSON.stringify(detail.tool_input, null, 2),
        ].join("\n")
  if (Array.from(question).length > 2000)
    return { kind: "local" as const, text: "The full request is too large for Telegram. Review it in OpenCode." }
  return { kind: decision.kind === "ask" ? ("question" as const) : ("approval" as const), text: question }
}

function retryableDelivery(row: TelegramDelivery) {
  return row.status === "uncertain" || row.status === "refused"
}

function isDecision(row: TelegramDelivery) {
  return row.kind === "approval" || row.kind === "question" || row.kind === "local"
}

function questionID(row: TelegramDelivery) {
  return row.question ?? row.id
}

function decisionCommandID(row: TelegramDelivery) {
  // Older messages printed the logical question ID. Keep accepting it for that receipt.
  const printed = /^(?:Question|Approval) \(([a-f0-9]{12})\)\n/.exec(row.text)?.[1]
  return printed === row.id.slice(0, 12) ? row.id : questionID(row)
}

function decisionNotice(row: TelegramDelivery, id: string) {
  if (row.kind === "question")
    return "Question (" + id.slice(0, 12) + ")\n" + row.text + "\nReply directly or use /answer ID text."
  if (row.kind === "approval")
    return "Approval (" + id.slice(0, 12) + ")\n" + row.text + "\nReply /approve or /deny, or include the ID."
  return row.text
}

function decisionText(text: string) {
  // Compare the request body independently of instructions shipped with earlier receipts.
  return text
    .replace(/^(Question|Approval) \([a-f0-9]{12}\)\n/, "")
    .replace(
      /\n(?:Reply \/answer followed by your answer\.|Reply directly or use \/answer ID text\.|Reply \/approve or \/deny(?:, or include the ID)?\.)$/,
      "",
    )
}

function decisionReceipt(row: TelegramDelivery): TelegramDelivery[] {
  if (row.status === "pending" || row.status === "preparing") return []
  const { task: _task, ...receipt } = row
  return [{ ...receipt, status: row.status === "sending" ? "uncertain" : row.status }]
}

function retireDecisions(state: TelegramState, stale: TelegramDelivery[]) {
  if (!stale.length) return state
  return {
    ...state,
    deliveries: state.deliveries.filter((row) => !stale.includes(row)),
    messages: [...(state.messages ?? []), ...stale.flatMap(decisionReceipt)],
  }
}

function reconcileDecisions(state: TelegramState, work: TelegramWork, pending: TelegramDelivery[]) {
  const saved = state.deliveries.filter((row) => row.input === work.input && isDecision(row))
  const matches = (a: TelegramDelivery, b: TelegramDelivery) =>
    questionID(a) === questionID(b) && a.kind === b.kind && decisionText(a.text) === b.text
  const reconciled = retireDecisions(
    state,
    saved.filter((row) => !pending.some((current) => matches(row, current))),
  )
  const messages = reconciled.messages ?? []
  const fresh = pending
    .filter((row) => !saved.some((previous) => matches(previous, row)))
    .map((row) => {
      const id = messages.some((previous) => previous.id === row.id) ? key(row.id, row.kind, messages.length) : row.id
      return { ...row, id, text: decisionNotice(row, id) }
    })
  if (!fresh.length) return reconciled
  return { ...reconciled, deliveries: [...reconciled.deliveries, ...fresh] }
}

function enqueue(rows: readonly TelegramDelivery[], delivery: TelegramDelivery): TelegramDelivery[] {
  return rows.some((row) => row.id === delivery.id) ? [...rows] : [...rows, delivery]
}
function permitted(
  binding: TelegramBinding,
  state: TelegramState,
  requester: string,
  group: boolean,
  chat = binding.target?.chat_id,
) {
  const owner = requester === binding.owner_id
  return (
    (owner || (!state.access.ignored_users.includes(requester) && state.access.allowed_users.includes(requester))) &&
    (!group || (!!chat && state.access.allowed_chats.includes(chat)))
  )
}
function withTelegramAccess(
  state: TelegramState,
  binding: TelegramBinding,
  access: TelegramState["access"],
): TelegramState {
  const updated = { ...state, access }
  const held = updated.participation
  const source = held?.source
  if (!source || permitted(binding, updated, source.requester, source.route.group, source.route.chat)) return updated
  const candidate = held.candidate
  return {
    ...updated,
    participation: { after: held.after, last_attempt: held.last_attempt, last_sent: held.last_sent, candidate: null },
    deliveries: updated.deliveries.filter((row) => row.id !== candidate?.id || row.status === "sent"),
    ...(candidate?.inference
      ? {
          media_cancellations: [
            ...(updated.media_cancellations ?? []),
            {
              workspace: candidate.target.workspace,
              inference: candidate.inference,
            },
          ],
        }
      : {}),
  }
}
function accessChange(
  binding: TelegramBinding,
  access: TelegramState["access"],
  list: keyof TelegramState["access"],
  operation: "add" | "remove",
  id: string,
) {
  if (!(list === "allowed_chats" ? /^-[1-9][0-9]*$/ : /^[1-9][0-9]*$/).test(id))
    throw new Error("Use a " + (list === "allowed_chats" ? "negative group" : "positive user") + " Telegram ID.")
  if (id === binding.owner_id) throw new Error("The Bot owner is always allowed and cannot be removed or ignored.")
  return {
    ...access,
    [list]: operation === "add" ? [...new Set([...access[list], id])] : access[list].filter((value) => value !== id),
  }
}

import {
  APIError,
  NotFound,
  TransportError,
  type AgentConfigurationInput,
  type Client,
  type CreateInput,
  type JsonObject,
  type NamedAgent,
  type RequestOptions,
} from "@cybros/agent"
import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import { NexusBot } from "@opencode/schema/nexus-bot"
import { StoreDocument } from "./document"
import { Presets } from "./presets"
import { InputAdmissions } from "./admission"
import { externalBot, externalRoles, isSubagentTool } from "./bot-policy"
import { compactionInstructions } from "./capabilities"
import { memoryContext, ownerSpeaker } from "./speakers"
import { Channels, ChannelsError } from "./channels"
import { isPersonalDesk, personalBot, personalDeskSurface } from "./personal-desk"

export { personalBot } from "./personal-desk"

const personalSettings = {
  audience: "owner",
  home_workspace_public_id: null,
  preset_public_id: "",
  welcome_message: null,
  subagent: true,
} as const

const Locator = Schema.Struct({ public_id: Schema.String, workspace_public_id: Schema.String })
const Receipt = Schema.Struct({
  action: Schema.String,
  request: Schema.Record(Schema.String, Schema.MutableJson),
  selected: Locator,
  completed_at: Schema.Number,
})
const Pending = Schema.Struct({
  key: Schema.String,
  action: Schema.String,
  request: Schema.Record(Schema.String, Schema.MutableJson),
  previous: Schema.NullOr(Locator),
  selected: Schema.optional(Locator),
  workspace: Schema.optional(Schema.String),
  home_workspace: Schema.optional(Schema.String),
  create: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
  source: Schema.optional(Locator),
  fork: Schema.optional(
    Schema.Struct({ turn_public_id: Schema.String, variant_public_id: Schema.optional(Schema.String) }),
  ),
})
const State = Schema.Struct({
  current: Schema.NullOr(Locator),
  pending: Schema.optional(Pending),
  receipts: Schema.Record(Schema.String, Receipt),
})
const Creation = Schema.Struct({
  request: Schema.Record(Schema.String, Schema.MutableJson),
  name: Schema.String,
  display_name: Schema.String,
  description: Schema.String,
  settings: NexusBot.Settings,
  configuration: Schema.Record(Schema.String, Schema.MutableJson),
  instructions: Schema.String,
  summarizer: Schema.optional(Schema.NullOr(Schema.String)),
  public_id: Schema.optional(Schema.String),
})

export class Bots {
  private readonly settings = new Map<string, StoreDocument<NexusBot.Settings>>()
  private readonly conversations = new Map<string, StoreDocument<typeof State.Type>>()
  private readonly gates = new Map<string, Promise<void>>()
  private readonly creations = new Map<string, StoreDocument<typeof Creation.Type>>()
  private readonly admissions: InputAdmissions
  private own?: string

  constructor(
    private readonly member: Client,
    private readonly presets: Presets,
    private readonly base: () => AgentConfigurationInput,
    private readonly runner: string,
    private readonly environment?: () => Record<string, JsonObject>,
    private readonly event?: (name: string, value: Schema.Json) => Promise<void>,
    admissions?: InputAdmissions,
    private readonly hints?: (model: string) => string,
    private readonly channels = new Channels(member.profile.storeEntries),
    private readonly defaultWorkspace?: () => string,
  ) {
    this.admissions = admissions ?? new InputAdmissions(member)
  }

  async command(command: NexusBot.Command, options?: { signal: AbortSignal }) {
    if (command.action === "bot.submit") return this.submit(command)
    if ("id" in command && command.id === personalBot) return this.personal(command, options)
    const agents = (await this.member.profile.agents.list(options)).filter(
      (agent) => agent.scope === "instance" && agent.name.startsWith("bot-"),
    )

    if (command.action === "bot.list")
      return Promise.all(
        agents.map(async (agent) => ({
          ...agent,
          settings: await this.readSettings(agent.public_id),
          current: (await this.state(agent.public_id).read())?.current ?? null,
        })),
      )
    if (command.action === "bot.create") return this.create(command, agents)

    const agent = agents.find((row) => row.public_id === command.id)

    if (!agent) throw new Error("Unknown application Bot.")
    if (command.action === "bot.duplicate") {
      const settings = await this.readSettings(agent.public_id)
      const displayName =
        command.display_name === undefined
          ? agent.display_name
          : command.display_name?.trim()
            ? command.display_name
            : null

      return this.create(
        {
          action: "bot.create",
          name: command.name,
          description: agent.description,
          display_name: displayName ?? command.name,
          settings: {
            preset_public_id: settings.preset_public_id,
            audience: command.audience ?? "owner",
            welcome_message: settings.welcome_message,
            subagent: settings.subagent,
          },
        },
        agents,
      )
    }
    if (command.action === "bot.read")
      return {
        ...agent,
        settings: await this.readSettings(agent.public_id),
        current: (await this.state(agent.public_id).read())?.current ?? null,
      }
    if (command.action === "bot.remove") {
      await this.member.profile.agents.remove(agent.name)
      return null
    }
    if (command.action === "bot.history")
      return this.member.conversations.list(
        {
          archived: command.archived,
          after: command.after,
          limit: command.limit,
          answering_user_public_id: agent.public_id,
          metadata_key: "opencode.bot",
          metadata_value: agent.public_id,
          order_by: "last_activity_at",
          order: "desc",
        },
        options,
      )
    if (command.action === "bot.configure") {
      return this.serial(agent.public_id, async () => {
        await this.recover(agent.public_id)
        const current = await this.readSettings(agent.public_id)
        const next = { ...current, ...command.settings }

        if (current.audience === "external" && next.audience !== "external")
          throw new Error("Duplicate an External Bot to create a Personal Bot.")
        if (next.home_workspace_public_id) await this.member.workspaces.fetch(next.home_workspace_public_id)

        const prepared = await this.prepare(next, agent.public_id)

        await this.settingsDocument(agent.public_id).change(() => next)
        const updated = await this.member.profile.agents.declare(agent.name, {
          scope: "instance",
          description: command.description ?? agent.description,
          display_name: command.display_name ?? agent.display_name,
          configuration: prepared.configuration,
          system_prompt: prepared.instructions,
          summarizer: prepared.summarizer,
        })
        return { ...updated, settings: next }
      })
    }

    if (!("key" in command)) throw new Error("Unknown Bot command.")

    return this.serial(agent.public_id, () => this.switch(agent.public_id, command))
  }

  private async personal(
    command: Exclude<Extract<NexusBot.Command, { id: string }>, { action: "bot.submit" }>,
    options?: { signal: AbortSignal },
  ) {
    if (command.action === "bot.read")
      return {
        public_id: personalBot,
        name: "personal",
        handle: "personal",
        display_name: "Personal Agent",
        description: "Direct personal reach for the owner.",
        configuration: { default_model: this.base().default_model ?? null },
        settings: await this.readSettings(personalBot),
        current: (await this.state(personalBot).read())?.current ?? null,
      }
    if (command.action === "bot.history")
      return this.member.conversations.list(
        {
          archived: command.archived,
          after: command.after,
          limit: command.limit,
          answering_user_public_id: await this.ownUser(options),
          metadata_key: "opencode.bot",
          metadata_value: personalBot,
          order_by: "last_activity_at",
          order: "desc",
        },
        options,
      )
    if (command.action === "bot.configure" || command.action === "bot.duplicate" || command.action === "bot.remove")
      throw new Error("The Personal Agent is not an editable application Bot.")
    if (!("key" in command)) throw new Error("Unknown Bot command.")

    return this.serial(personalBot, () => this.switch(personalBot, command))
  }

  personalDesk(workspace: string, runner?: string, options?: RequestOptions) {
    return this.serial(personalBot, async () => {
      await this.recover(personalBot)
      const current = (await this.state(personalBot).read())?.current
      const answerer = await this.ownUser(options)

      return this.channels.ensurePersonalDesk({
        client: this.member,
        workspace_public_id: workspace,
        default_runner_executor_public_id: runner,
        answering_user_public_id: answerer,
        owner_speaker_public_id: await ownerSpeaker(this.member, answerer, options),
        current_id: current?.workspace_public_id === workspace ? current.public_id : undefined,
      })
    })
  }

  async channelConversation(target: string, workspace: string, options?: RequestOptions) {
    if (target === personalBot) return this.personalDesk(workspace, undefined, options)

    const agents = await this.member.profile.agents.list(options)
    const owner = await this.ownUser(options)
    const bot = agents.find(
      (agent) =>
        (agent.public_id === target || agent.name === target) &&
        agent.scope === "instance" &&
        agent.name.startsWith("bot-") &&
        agent.derived_from_public_id === owner,
    )

    if (!bot) throw new ChannelsError("Unknown editable channel target: " + target, "channel_target_invalid")

    return this.serial(bot.public_id, async () => {
      await this.recover(bot.public_id)
      const current = (await this.state(bot.public_id).read())?.current
      const chat =
        current &&
        (await this.member
          .workspace(current.workspace_public_id)
          .conversation(current.public_id)
          .fetch(options)
          .catch((error: unknown) => {
            if (!(error instanceof NotFound)) throw error
          }))

      if (chat && !chat.archived_at) {
        if (chat.workspace_public_id !== workspace)
          throw new ChannelsError("Target Bot is active in another workspace.", "channel_target_invalid")
        if (
          chat.answering_user_public_id !== bot.public_id ||
          chat.metadata["opencode.bot"] !== bot.public_id ||
          chat.side
        )
          throw new ChannelsError("Target conversation does not belong to this Bot.", "channel_target_invalid")
        return chat
      }

      const settings = await this.readSettings(bot.public_id)

      if (settings.home_workspace_public_id && settings.home_workspace_public_id !== workspace)
        throw new ChannelsError("Target Bot has a different Home Workspace.", "channel_target_invalid")

      const switched = await this.switch(
        bot.public_id,
        {
          action: "bot.current",
          id: bot.public_id,
          key: crypto.randomUUID(),
        },
        workspace,
      )

      return this.member.workspace(workspace).conversation(switched.selected.public_id).fetch(options)
    })
  }

  private async ownUser(options?: RequestOptions) {
    this.own ??= (await this.member.profile.fetch(options)).member.public_id
    return this.own
  }

  private async create(command: Extract<NexusBot.Command, { action: "bot.create" }>, agents: NamedAgent[]) {
    const request = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.MutableJson)))(
      JSON.stringify(command),
    )
    const name = "bot-" + command.name
    const document =
      this.creations.get(name) ??
      new StoreDocument(
        this.member.profile.storeEntries,
        "opencode.bot-creation",
        name,
        Schema.decodeUnknownSync(Creation),
      )

    this.creations.set(name, document)

    const prior = await document.read()

    if (prior && !isDeepStrictEqual(prior.request, request))
      throw new Error("This Bot name belongs to another creation request.")
    if (!prior && agents.some((agent) => agent.name === name)) throw new Error("This Bot name is already in use.")

    const candidate = prior ?? (await this.prepareCreation(command, request))
    const intent = await document.change((current) => current ?? candidate)

    if (!isDeepStrictEqual(intent.request, request))
      throw new Error("This Bot name belongs to another creation request.")
    const known = intent.public_id ? agents.find((agent) => agent.public_id === intent.public_id) : undefined

    if (intent.public_id && !known) throw new Error("This Bot identity has been removed.")

    const agent =
      known ??
      (await this.member.profile.agents
        .declare(name, {
          scope: "instance",
          display_name: intent.display_name,
          description: intent.description,
          configuration: intent.configuration,
          system_prompt: intent.instructions,
          summarizer: intent.summarizer === undefined ? compactionInstructions : intent.summarizer,
          create_only: true,
        })
        .catch(async (error: unknown) => {
          if (
            !(
              error instanceof TransportError ||
              (error instanceof APIError && (error.status >= 500 || error.status === 409))
            )
          )
            throw error

          const existing = (await this.member.profile.agents.list()).find(
            (row) => row.name === name && row.scope === "instance",
          )

          if (!existing) throw error
          return existing
        }))

    if (!intent.public_id) await document.change((current) => ({ ...current!, public_id: agent.public_id }))
    const saved = await this.settingsDocument(agent.public_id).change((current) => current ?? intent.settings)

    return { ...agent, settings: saved }
  }

  private async prepareCreation(
    command: Extract<NexusBot.Command, { action: "bot.create" }>,
    request: typeof Creation.Type.request,
  ) {
    const catalog = await this.presets.catalog()
    const settings = {
      audience: "owner" as const,
      home_workspace_public_id: null,
      preset_public_id: catalog.default_bot_preset_public_id,
      welcome_message: null,
      subagent: true,
      ...command.settings,
    }

    if (settings.home_workspace_public_id) await this.member.workspaces.fetch(settings.home_workspace_public_id)

    const prepared = await this.prepare(settings)

    return {
      request,
      name: "bot-" + command.name,
      display_name: command.display_name ?? command.name,
      description: command.description,
      settings,
      configuration: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.MutableJson)))(
        JSON.stringify(prepared.configuration),
      ),
      instructions: prepared.instructions,
      summarizer: prepared.summarizer,
    }
  }

  submit(command: Extract<NexusBot.Command, { action: "bot.submit" }>, author = this.member) {
    return this.serial(command.id, () =>
      this.admissions.submit(this.admission(command), () => this.prepareInput(command, author), author),
    )
  }

  capture(command: Extract<NexusBot.Command, { action: "bot.submit" }>, author = this.member) {
    return this.serial(command.id, () =>
      this.admissions.capture(this.admission(command), () => this.prepareInput(command, author)),
    )
  }

  private admission(command: Extract<NexusBot.Command, { action: "bot.submit" }>) {
    return {
      ...command,
      request: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.MutableJson)))(
        JSON.stringify(command),
      ),
    }
  }

  private async prepareInput(command: Extract<NexusBot.Command, { action: "bot.submit" }>, author: Client) {
    const personal = command.id === personalBot
    const settings = await this.readSettings(command.id)
    const current = (await this.state(command.id).read())?.current

    if (
      !personal &&
      (!current || current.public_id !== command.conversation || current.workspace_public_id !== command.workspace)
    )
      throw new Error("Select this Bot's current conversation before submitting new input.")

    const chat = author.workspace(command.workspace).conversation(command.conversation)
    const info = await chat.fetch()
    const answerer = personal ? await this.ownUser() : command.id

    if (info.answering_user_public_id !== answerer || (!personal && info.archived_at) || info.side)
      throw new Error("This Bot conversation cannot receive input.")
    if (settings.audience === "external" && !command.speaker)
      throw new Error("External Bot inputs require their requester identity.")

    const prepared = personal ? await this.presets.resolve(this.base()) : await this.prepare(settings, command.id)
    const previous =
      command.model === undefined
        ? await this.admissions.modelSelection(command.workspace, command.conversation)
        : undefined
    const model = command.model ?? previous?.model ?? prepared.configuration.default_model

    if (!model) throw new Error("Select a Bot model before submitting input.")

    return {
      kind: command.observe ? "message" : "direct_reply",
      delivery_mode: command.delivery,
      deliver_at: command.deliver_at,
      expected_steering_run_public_id: command.expected_steering_run_public_id,
      text: command.text,
      ...(command.attachments ? { attachments: [...command.attachments] } : {}),
      answering_user_public_id: answerer,
      ...(command.speaker ? { speaker_public_id: command.speaker } : {}),
      model: { model },
      model_selection: previous ?? {
        source: command.model ? "explicit" : "default",
        model,
        constraint: command.model ? "route" : "any",
        alternatives: [],
      },
      agent_configuration: Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.MutableJson)),
      )(
        JSON.stringify({
          ...prepared.configuration,
          system_prompt: { content: [prepared.instructions, this.hints?.(model)].filter(Boolean).join("\n\n") },
          summarizer: prepared.summarizer === null ? null : { content: prepared.summarizer },
        }),
      ),
      fallback_models: prepared.configuration.fallback_models ?? [],
      ...(settings.audience === "owner" && this.environment ? { executor_contexts: this.environment() } : {}),
    } satisfies CreateInput
  }

  async usingPreset(id: string) {
    const agents = await this.member.profile.agents.list()
    for (const agent of agents.filter((row) => row.scope === "instance" && row.name.startsWith("bot-"))) {
      if ((await this.settingsDocument(agent.public_id).read())?.preset_public_id === id)
        return agent.display_name || agent.name
    }
  }

  private settingsDocument(id: string) {
    const document =
      this.settings.get(id) ??
      new StoreDocument(
        this.member.profile.storeEntries,
        "opencode.bots",
        id,
        Schema.decodeUnknownSync(NexusBot.Settings),
      )

    this.settings.set(id, document)
    return document
  }

  private async readSettings(id: string) {
    const settings = await this.settingsDocument(id).read()

    if (!settings && id === personalBot) return { ...personalSettings }
    if (!settings) throw new Error("This Bot has no saved application settings.")
    return settings
  }

  private state(id: string) {
    const document =
      this.conversations.get(id) ??
      new StoreDocument(
        this.member.profile.storeEntries,
        "opencode.bot-conversations",
        id,
        Schema.decodeUnknownSync(State),
      )

    this.conversations.set(id, document)
    return document
  }

  private serial<A>(id: string, run: () => Promise<A>) {
    const pending = (this.gates.get(id) ?? Promise.resolve()).then(run)

    this.gates.set(
      id,
      pending.then(
        () => {},
        () => {},
      ),
    )
    return pending
  }

  private async prepare(settings: NexusBot.Settings, self?: string) {
    const snapshot = await this.presets.snapshot()
    const prepared = await this.presets.resolve(this.base(), settings.preset_public_id, undefined, snapshot)
    const configuration = prepared.configuration

    configuration.runner_tool_names = (configuration.runner_tool_names ?? []).filter((name) => name !== "code")
    configuration.tool_definitions = configuration.tool_definitions?.filter((entry) => {
      const fields = Schema.decodeUnknownSync(
        Schema.Struct({
          function: Schema.optional(Schema.Struct({ name: Schema.String })),
          canonical: Schema.optional(Schema.String),
        }),
      )(entry)

      return fields.function?.name !== "code" && (settings.subagent || !isSubagentTool(fields.canonical ?? ""))
    })
    if (!settings.subagent)
      configuration.kernel_tools = configuration.kernel_tools?.filter((name) => !isSubagentTool(name))
    if (settings.audience === "external") {
      const catalog = snapshot.kernel ?? (await this.member.tools.list())
      const wire = Object.fromEntries(catalog.map((tool) => [tool.canonical_name, tool.name]))
      const peers = await this.externalPeers(self)
      configuration.delegation_catalog = externalRoles(configuration, peers, wire)
      Object.assign(configuration, externalBot(configuration, peers, wire, prepared.mcp_names))
    }

    return {
      configuration,
      summarizer: prepared.summarizer,
      instructions:
        prepared.instructions +
        "\n\nBot main conversations keep Code Mode off." +
        (settings.subagent ? "" : " Complete work directly; Subagent is off."),
    }
  }

  private async externalPeers(self?: string) {
    const agents = (await this.member.profile.agents.list()).filter(
      (agent) => agent.scope === "instance" && agent.name.startsWith("bot-"),
    )
    const catalog = await this.presets.catalog()
    const selected = await Promise.all(
      agents.map(async (agent) => {
        if (agent.public_id === self) return agent
        const settings = await this.settingsDocument(agent.public_id).read()
        const preset = catalog.presets.find((entry) => entry.public_id === settings?.preset_public_id)
        return settings?.audience === "external" && (preset?.configuration.model || this.base().default_model)
          ? agent
          : undefined
      }),
    )
    return selected.filter((agent) => agent !== undefined).sort((a, b) => a.public_id.localeCompare(b.public_id))
  }

  private async switch(
    id: string,
    command: Exclude<Extract<NexusBot.Command, { key: string }>, { action: "bot.submit" }>,
    fallbackWorkspace?: string,
  ) {
    const personal = id === personalBot
    const document = this.state(id)
    const request = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.MutableJson))(
      Object.fromEntries(Object.entries(command).filter(([key]) => key !== "key")),
    )
    const original = await document.read()
    const prior =
      original?.receipts[command.key] ?? (original?.pending?.key === command.key ? original.pending : undefined)

    if (prior && (prior.action !== command.action || !isDeepStrictEqual(prior.request, request)))
      throw new Error("This operation key belongs to another Bot command.")

    await this.recover(id)

    const state = (await document.read()) ?? { current: null, receipts: {} }
    const receipt = state.receipts[command.key]

    if (receipt) return { current: state.current, selected: receipt.selected, replayed: true }

    const settings = await this.readSettings(id)
    const answerer = personal ? await this.ownUser() : id
    const audience = personal ? "owner" : settings.audience
    const pending: typeof Pending.Type = { key: command.key, action: command.action, request, previous: state.current }
    const selected =
      command.action === "bot.current" && state.current
        ? await this.member
            .workspace(state.current.workspace_public_id)
            .conversation(state.current.public_id)
            .fetch()
            .catch((error: unknown) => {
              if (!(error instanceof NotFound)) throw error
            })
        : undefined
    const home =
      settings.home_workspace_public_id ??
      fallbackWorkspace ??
      (personal && (command.action === "bot.new" || command.action === "bot.current")
        ? (this.defaultWorkspace?.() ?? (await this.member.workspaces.list({ limit: 1 })).items[0]?.public_id)
        : undefined)
    const canonical =
      personal && command.action === "bot.current"
        ? await this.channels.ensurePersonalDesk({
            client: this.member,
            workspace_public_id: selected && !selected.archived_at ? selected.workspace_public_id : (home ?? ""),
            answering_user_public_id: answerer,
            default_runner_executor_public_id: this.runner,
            owner_speaker_public_id: await ownerSpeaker(this.member, answerer),
            current_id: selected && !selected.archived_at ? selected.public_id : undefined,
          })
        : undefined
    const current = canonical ?? (selected && !selected.archived_at ? selected : undefined)
    const next: typeof Pending.Type = current
      ? { ...pending, selected: { public_id: current.public_id, workspace_public_id: current.workspace_public_id } }
      : command.action === "bot.resume" || command.action === "bot.fork"
        ? {
            ...pending,
            ...(command.action === "bot.resume"
              ? { selected: { public_id: command.conversation, workspace_public_id: command.workspace } }
              : {
                  source: { public_id: command.conversation, workspace_public_id: command.workspace },
                  fork: {
                    turn_public_id: command.turn,
                    ...(command.variant ? { variant_public_id: command.variant } : {}),
                  },
                }),
          }
        : {
            ...pending,
            workspace: command.action === "bot.workspace" ? command.workspace : home,
            ...(command.action === "bot.workspace" ? { home_workspace: command.workspace } : {}),
            create: {
              answering_user_public_id: answerer,
              default_runner_executor_public_id: audience === "external" ? null : this.runner,
              metadata: {
                "opencode.bot": id,
                "opencode.title_pending": true,
                ...(personal ? { "opencode.surface": personalDeskSurface } : {}),
              },
              memory_context: Schema.decodeUnknownSync(
                Schema.fromJsonString(Schema.Record(Schema.String, Schema.MutableJson)),
              )(JSON.stringify(memoryContext({ audience }))),
            },
          }

    if (!next.selected && !next.source && !next.workspace)
      throw new Error("Choose a Home Workspace before opening a Bot conversation.")
    if (next.home_workspace) {
      const workspace = await this.member.workspaces.fetch(next.home_workspace)

      if (workspace.state === "archived") throw new Error("Choose an active Home Workspace.")
    }
    const target = next.selected ?? next.source

    if (target) {
      const conversation = await this.member
        .workspace(target.workspace_public_id)
        .conversation(target.public_id)
        .fetch()

      if (
        conversation.answering_user_public_id !== answerer ||
        (conversation.metadata["opencode.bot"] !== id && !(personal && (canonical || isPersonalDesk(conversation)))) ||
        conversation.side
      )
        throw new Error("Choose a root conversation from this Bot's history.")
    }

    await document.change(() => ({
      ...state,
      pending: next,
      receipts: Object.fromEntries(
        Object.entries(state.receipts).filter(([, row]) => row.completed_at > Date.now() - 86400000),
      ),
    }))
    await this.recover(id)

    const completed = (await document.read())!

    return { current: completed.current, selected: completed.receipts[command.key].selected, replayed: false }
  }

  private async recover(id: string) {
    const document = this.state(id)
    const state = await document.read()
    const pending = state?.pending

    if (!state || !pending) return

    const created = pending.selected
      ? undefined
      : pending.source
        ? await this.member
            .workspace(pending.source.workspace_public_id)
            .conversation(pending.source.public_id)
            .fork(pending.fork!, { idempotencyKey: pending.key })
            .catch(async (error: unknown) => {
              if (error instanceof APIError && error.status < 500 && ![408, 429].includes(error.status))
                await document.change((current) => ({ current: current!.current, receipts: current!.receipts }))

              throw error
            })
        : await this.member
            .workspace(pending.workspace!)
            .conversations.create(pending.create!, { idempotencyKey: pending.key })
    const selected = pending.selected ?? {
      public_id: created!.conversation.public_id,
      workspace_public_id: created!.conversation.workspace_public_id,
    }

    if (!pending.selected)
      await document.change((current) => ({ ...current!, pending: { ...current!.pending!, selected } }))

    const chat = this.member.workspace(selected.workspace_public_id).conversation(selected.public_id)
    const fetched = await chat.fetch()
    const info = fetched.archived_at ? await chat.unarchive() : fetched

    if (info.metadata["opencode.bot"] !== id || (id === personalBot && !isPersonalDesk(info)))
      await chat.update({
        metadata: {
          ...info.metadata,
          "opencode.bot": id,
          ...(id === personalBot ? { "opencode.surface": personalDeskSurface } : {}),
        },
        lock_version: info.lock_version,
      })
    if (id === personalBot) await this.channels.selectPersonalDesk(info)
    if (pending.previous && !isDeepStrictEqual(pending.previous, selected)) {
      const workspace = await this.member.workspaces
        .fetch(pending.previous.workspace_public_id)
        .catch((error: unknown) => {
          if (!(error instanceof NotFound)) throw error
        })

      if (workspace && workspace.state !== "archived") {
        await this.member
          .workspace(pending.previous.workspace_public_id)
          .conversation(pending.previous.public_id)
          .archive()
          .catch((error: unknown) => {
            if (!(error instanceof NotFound)) throw error
          })
        await this.event?.("conversation.archived", {
          workspace: pending.previous.workspace_public_id,
          conversation: pending.previous.public_id,
        })
      }
    }

    if (pending.home_workspace)
      await this.settingsDocument(id).change((current) => ({
        ...(current ?? (id === personalBot ? { ...personalSettings } : current!)),
        home_workspace_public_id: pending.home_workspace!,
      }))

    await document.change((current) => ({
      current: selected,
      receipts: {
        ...current!.receipts,
        [pending.key]: { action: pending.action, request: pending.request, selected, completed_at: Date.now() },
      },
    }))
  }
}

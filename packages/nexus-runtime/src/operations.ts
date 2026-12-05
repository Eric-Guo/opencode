import { TURN_POSITION_CEILING } from "./history"
import { executionSnapshot, repairTaskKey } from "./execution"
import { Schema } from "effect"
import { Nexus } from "@opencode/schema/nexus"
import {
  APIError,
  Conflict,
  NotFound,
  TransportError,
  type AccessEntry,
  type CheckpointRestoration,
  type Client,
  type ExecutorClient,
  type RequestOptions,
  type Run,
  type Step,
  type TurnPage,
  type UpdateSchedule,
} from "@cybros/agent"
import { approvalGrant } from "./approval-grant"
import { listTerminalRuns } from "./terminal-runs"
import { SkillOperation, skillOperation } from "./operation-skills"
import { Channels } from "./channels"
import { Inbox, type InboxRun } from "./inbox"
import { preparePrompt, Routines, wakeForDoes } from "./routines"
import { SkillDrafts } from "./skill-drafts"
import { personalBot } from "./bots"
import type { NexusApplication } from "./application"

const Workspace = { workspace: Schema.optional(Schema.NonEmptyString) }
const Conversation = {
  workspace: Schema.optional(Schema.NonEmptyString),
  conversation: Schema.NonEmptyString,
  addressed: Schema.optional(Schema.Boolean),
}
const ScheduleRule = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("once"), run_at: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("interval"), starts_at: Schema.String, every_seconds: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("daily"), local_time: Schema.String, time_zone: Schema.String }),
])
const RunScope = {
  workspace: Schema.optional(Schema.NonEmptyString),
  run: Schema.NonEmptyString,
  addressed: Schema.optional(Schema.Boolean),
}
const Page = { after: Schema.optional(Schema.String) }
const Turn = { ...Conversation, turn: Schema.NonEmptyString }
const Task = { ...RunScope, task: Schema.NonEmptyString }
const Key = { key: Schema.NonEmptyString }

export const RunsOperation = Schema.Struct({
  action: Schema.Literal("runs"),
  ...Page,
  attention: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
})

export const CreateRunOperation = Schema.Struct({
  action: Schema.Literal("run.create"),
  ...Workspace,
  ...Key,
  prompt: Schema.NonEmptyString.check(Schema.isPattern(/\S/)),
  model: Schema.optional(Schema.NonEmptyString),
  preset: Schema.optional(Schema.NonEmptyString),
  runner: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  directory: Schema.optional(Schema.NonEmptyString),
  instructions: Schema.optional(Schema.String),
  code_mode: Schema.optional(Schema.Boolean),
  prompt_mechanism: Schema.optional(Schema.Literals(["default", "raw", "assembly"])),
})

export const SideOperation = Schema.Struct({
  action: Schema.Literal("side"),
  ...Workspace,
  conversation: Schema.optional(Schema.NonEmptyString),
  ...Key,
  tools: Schema.optional(Schema.Literals(["read", "write"])),
  text: Schema.optional(Schema.String),
  approval: Schema.optional(Schema.Literals(["bypass", "ask", "rules"])),
  code_mode: Schema.optional(Schema.Boolean),
  subagent: Schema.optional(Schema.Boolean),
})

export const Operation = Schema.Union([
  SkillOperation,
  CreateRunOperation,
  Schema.Struct({ action: Schema.Literal("asks") }),
  Schema.Struct({ action: Schema.Literals(["identity", "rules"]) }),
  Schema.Struct({ action: Schema.Literal("followers"), side: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ action: Schema.Literal("adaptations"), model: Schema.optional(Schema.String) }),
  Schema.Struct({
    action: Schema.Literal("personal_desk"),
    ...Workspace,
    attach_runner: Schema.optional(Schema.Boolean),
    default_runner_executor_public_id: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("inbox"), ...Workspace }),
  Schema.Struct({
    action: Schema.Literal("inbox.snooze"),
    ...Workspace,
    conversation: Schema.NonEmptyString,
    until_at: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("inbox.done"), ...Workspace, conversation: Schema.NonEmptyString }),
  Schema.Struct({
    action: Schema.Literal("inbox.read"),
    ...Workspace,
    conversation: Schema.NonEmptyString,
    activity_at: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("channels"), ...Workspace }),
  Schema.Struct({
    action: Schema.Literal("channels.source"),
    ...Workspace,
    source_key: Schema.String,
    name: Schema.String,
    kind: Schema.optional(Schema.String),
    enabled: Schema.optional(Schema.Boolean),
    target: Schema.optional(Schema.String),
    accept_mode: Schema.optional(Schema.String),
    allowed_senders: Schema.optional(Schema.Array(Schema.String)),
    allowed_bots: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ action: Schema.Literal("channels.source.rm"), ...Workspace, source_key: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("channels.attention"),
    ...Workspace,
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
  Schema.Struct({
    action: Schema.Literal("channels.ingest"),
    ...Workspace,
    source_key: Schema.String,
    external_id: Schema.String,
    thread_key: Schema.String,
    text: Schema.String,
    actor_id: Schema.optional(Schema.String),
    actor_kind: Schema.optional(Schema.String),
    addressed: Schema.optional(Schema.Boolean),
    delivery_mode: Schema.optional(Schema.Literals(["steer", "steer_now", "queue"])),
    payload: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
    model: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("channels.outbox.enqueue"),
    ...Workspace,
    channel_key: Schema.String,
    thread_key: Schema.String,
    body: Schema.String,
    purpose: Schema.optional(Schema.String),
    conversation: Schema.optional(Schema.NonEmptyString),
    proactive: Schema.optional(Schema.Boolean),
    metadata: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
    idempotency_key: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("channels.outbox.drain"),
    ...Workspace,
    channel_key: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Int),
    lease_seconds: Schema.optional(Schema.Int),
  }),
  Schema.Struct({ action: Schema.Literal("subscriptions"), ...Conversation }),
  Schema.Struct({
    action: Schema.Literal("subscriptions.create"),
    ...Conversation,
    source_key: Schema.String,
    thread_key: Schema.String,
    mode: Schema.optional(Schema.Literals(["active", "context_only"])),
  }),
  Schema.Struct({
    action: Schema.Literal("subscriptions.rm"),
    ...Conversation,
    subscription: Schema.optional(Schema.NonEmptyString),
    source_key: Schema.optional(Schema.String),
    thread_key: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("triggers.handback"),
    ...Workspace,
    trigger: Schema.optional(Schema.String),
    external_id: Schema.optional(Schema.String),
    source_key: Schema.optional(Schema.String),
    thread_key: Schema.optional(Schema.String),
    conversation: Schema.optional(Schema.NonEmptyString),
    reason: Schema.String,
    router: Schema.optional(Schema.NonEmptyString),
    model: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("routines"), ...Workspace }),
  Schema.Struct({
    action: Schema.Literal("routines.create"),
    ...Workspace,
    kind: Schema.Literal("event"),
    name: Schema.String,
    source_key: Schema.optional(Schema.String),
    instructions: Schema.optional(Schema.String),
    what: Schema.optional(Schema.String),
    pattern: Schema.optional(Schema.String),
    does: Schema.optional(Schema.String),
    enabled: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("routines.update"),
    ...Workspace,
    kind: Schema.Literals(["event", "time"]),
    public_id: Schema.NonEmptyString,
    conversation: Schema.optional(Schema.NonEmptyString),
    expected_lock_version: Schema.optional(Schema.Int),
    name: Schema.optional(Schema.String),
    source_key: Schema.optional(Schema.String),
    instructions: Schema.optional(Schema.String),
    what: Schema.optional(Schema.String),
    prompt: Schema.optional(Schema.String),
    pattern: Schema.optional(Schema.String),
    does: Schema.optional(Schema.String),
    enabled: Schema.optional(Schema.Boolean),
    rule: Schema.optional(ScheduleRule),
  }),
  Schema.Struct({
    action: Schema.Literal("routines.toggle"),
    ...Workspace,
    kind: Schema.Literals(["event", "time"]),
    public_id: Schema.NonEmptyString,
    conversation: Schema.optional(Schema.NonEmptyString),
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("routines.rm"),
    ...Workspace,
    kind: Schema.Literals(["event", "time"]),
    public_id: Schema.NonEmptyString,
    conversation: Schema.optional(Schema.NonEmptyString),
  }),
  Schema.Struct({ action: Schema.Literal("skills.drafts") }),
  Schema.Struct({
    action: Schema.Literal("skills.drafts.propose"),
    ...Workspace,
    name: Schema.String,
    scope: Schema.String,
    description: Schema.String,
    content: Schema.String,
    conversation: Schema.optional(Schema.NonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("skills.drafts.approve"),
    ...Workspace,
    public_id: Schema.NonEmptyString,
    revision: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("skills.drafts.dismiss"), public_id: Schema.NonEmptyString }),
  Schema.Struct({
    action: Schema.Literal("target"),
    workspace: Schema.optional(Schema.NonEmptyString),
    host: Schema.NonEmptyString,
    addressed: Schema.optional(Schema.Boolean),
    host_type: Schema.optional(Schema.Literals(["conversation", "run"])),
  }),
  Schema.Struct({
    action: Schema.Literal("conversations"),
    ...Page,
    archived: Schema.optional(Schema.Boolean),
    side: Schema.optional(Schema.Boolean),
  }),
  RunsOperation,
  Schema.Struct({ action: Schema.Literal("providers") }),
  Schema.Struct({ action: Schema.Literal("models") }),
  Schema.Struct({
    action: Schema.Literal("open"),
    workspace: Schema.optional(Schema.NonEmptyString),
    ...Key,
    model: Schema.optional(Schema.NonEmptyString),
    title: Schema.optional(Schema.String),
    runner: Schema.optional(Schema.String),
    environment: Schema.optional(Nexus.EnvironmentRoots),
    agent: Schema.optional(Schema.String),
    restricted: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("upload"),
    name: Schema.NonEmptyString,
    mime: Schema.String,
    content: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("fetch"),
    upload: Schema.NonEmptyString,
    representation: Schema.optional(Schema.Literals(["thumbnail", "preview"])),
  }),
  Schema.Struct({ action: Schema.Literal("prompt.show"), slot: Schema.optional(Schema.String) }),
  Schema.Struct({
    action: Schema.Literal("terminal.list"),
    workspace: Schema.optional(Schema.NonEmptyString),
    ...Page,
  }),
  Schema.Struct({
    action: Schema.Literal("terminal.open"),
    workspace: Schema.optional(Schema.NonEmptyString),
    ...Key,
    runner: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("call_tool"),
    ...Key,
    runner: Schema.NonEmptyString,
    tool: Schema.NonEmptyString,
    input: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
    timeout: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({
    action: Schema.Literal("say"),
    ...Conversation,
    ...Key,
    text: Schema.String,
    model: Schema.optional(Schema.NullOr(Schema.String)),
    preset: Schema.optional(Schema.String),
    attachments: Schema.optional(Schema.Array(Schema.String)),
    instructions: Schema.optional(Schema.String),
    approval: Schema.optional(Schema.Literals(["bypass", "ask", "rules"])),
    deliver_at: Schema.optional(Schema.String),
    deliver_in: Schema.optional(Schema.String),
    answering_user_public_id: Schema.optional(Schema.String),
    reasoning_effort: Schema.optional(Schema.String),
    reasoning_enabled: Schema.optional(Schema.Boolean),
    side: Schema.optional(Schema.Boolean),
    tools: Schema.optional(Schema.Array(Schema.String)),
    executor_contexts: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.MutableJson))),
    until: Schema.optional(
      Schema.Struct({
        command: Schema.String,
        attempts: Schema.optional(Schema.Int),
        directory: Schema.optional(Schema.String),
      }),
    ),
    delivery: Schema.optional(Schema.Literals(["queue", "steer", "steer_now"])),
  }),
  Schema.Struct({
    action: Schema.Literals(["conversation", "attach", "stop", "archive", "unarchive", "delete", "inputs", "compact"]),
    ...Conversation,
  }),
  Schema.Struct({ action: Schema.Literal("result"), ...Conversation, input: Schema.optional(Schema.NonEmptyString) }),
  Schema.Struct({ action: Schema.Literal("events"), ...Conversation, ...Page }),
  SideOperation,
  Schema.Struct({
    action: Schema.Literal("cost"),
    ...Conversation,
    amount: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    action: Schema.Literal("participants"),
    ...Conversation,
    principal: Schema.optional(Schema.String),
    level: Schema.optional(Schema.Literals(["full", "read", "none"])),
    remove: Schema.optional(Schema.Boolean),
    default: Schema.optional(Schema.Literals(["full", "read", "none"])),
  }),
  Schema.Struct({
    action: Schema.Literal("prompt.preview"),
    ...Conversation,
    prompt: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
    answering_user_public_id: Schema.optional(Schema.String),
    variables: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
    template: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
  }),
  Schema.Struct({
    action: Schema.Literal("history"),
    ...Conversation,
    after_position: Schema.optional(Schema.Int),
    before_position: Schema.optional(Schema.Int),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    include_execution: Schema.optional(Schema.Boolean),
    include_tool_outputs: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("turns"),
    ...Conversation,
    after_position: Schema.optional(Schema.Int),
    before_position: Schema.optional(Schema.Int),
    limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({
    action: Schema.Literal("input.edit"),
    ...Conversation,
    input: Schema.NonEmptyString,
    version: Schema.Int,
    text: Schema.optional(Schema.String),
    delivery: Schema.optional(Schema.Literals(["queue", "steer", "steer_now"])),
    deliver_at: Schema.optional(Schema.String),
    deliver_in: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("input.remove"), ...Conversation, input: Schema.NonEmptyString }),
  Schema.Struct({ action: Schema.Literal("input.reorder"), ...Conversation, inputs: Schema.Array(Schema.String) }),
  Schema.Struct({
    action: Schema.Literal("fork"),
    ...Conversation,
    ...Key,
    turn: Schema.optional(Schema.String),
    variant: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("rewind"),
    ...Turn,
    title: Schema.optional(Schema.String),
    ...Key,
    variant: Schema.optional(Schema.String),
    restore: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("regenerate"),
    ...Turn,
    ...Key,
    model: Schema.optional(Schema.String),
    model_selection: Schema.optional(
      Schema.Struct({
        source: Schema.Literals(["default", "inherited", "explicit"]),
        model: Schema.String,
        constraint: Schema.Literals(["any", "model", "provider", "route"]),
        alternatives: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
      }),
    ),
    fallback_models: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    restore: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ action: Schema.Literals(["turn", "variants", "turn.delete", "turn.request"]), ...Turn }),
  Schema.Struct({ action: Schema.Literal("turn.edit"), ...Turn, text: Schema.String }),
  Schema.Struct({
    action: Schema.Literals(["variant", "activate"]),
    ...Turn,
    variant: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("variant.visibility"),
    ...Turn,
    variant: Schema.NonEmptyString,
    concealed: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literals(["run", "run.result", "graph", "phases", "run.start", "run.resume", "run.delete"]),
    ...RunScope,
    follow: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literals(["run.stop", "run.pause"]),
    ...RunScope,
    force: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("transcript"),
    ...RunScope,
    before: Schema.optional(Schema.String),
    prefix: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  Schema.Struct({
    action: Schema.Literals(["task", "task.cancel", "task.compact", "request"]),
    ...Task,
  }),
  Schema.Struct({ action: Schema.Literal("terminal.realtime"), ...Task }),
  Schema.Struct({
    action: Schema.Literal("terminal.answer"),
    ...Task,
    connection_id: Schema.NonEmptyString,
    sdp: Schema.NonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("approve"),
    ...Task,
    always: Schema.optional(Schema.Boolean),
    match: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("deny"), ...Task, reason: Schema.optional(Schema.String) }),
  Schema.Struct({
    action: Schema.Literal("abandon"),
    ...RunScope,
    task: Schema.optional(Schema.NonEmptyString),
  }),
  Schema.Struct({
    action: Schema.Literal("retry"),
    ...RunScope,
    task: Schema.optional(Schema.NonEmptyString),
    model: Schema.optional(Schema.String),
    reasoning_effort: Schema.optional(Schema.String),
    reasoning_enabled: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("run.say"),
    ...RunScope,
    ...Key,
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(Schema.String)),
    delivery: Schema.optional(Schema.Literals(["queue", "steer", "steer_now"])),
  }),
  Schema.Struct({ action: Schema.Literal("run.inputs"), ...RunScope }),
  Schema.Struct({ action: Schema.Literal("run.input.remove"), ...RunScope, input: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("run.input.edit"),
    ...RunScope,
    input: Schema.String,
    version: Schema.Int,
    text: Schema.optional(Schema.String),
    delivery: Schema.optional(Schema.Literals(["queue", "steer", "steer_now"])),
  }),
  Schema.Struct({ action: Schema.Literal("run.events"), ...RunScope, ...Page }),
  Schema.Struct({
    action: Schema.Literal("append"),
    ...RunScope,
    ...Key,
    steps: Schema.mutable(Schema.Array(Schema.MutableJson)),
    expected_revision: Schema.optional(Schema.Int),
    resolve: Schema.optional(
      Schema.mutable(
        Schema.Array(
          Schema.Union([
            Schema.String,
            Schema.Struct({
              task: Schema.String,
              content: Schema.optional(Schema.MutableJson),
              outcome: Schema.optional(Schema.Literal("completed")),
            }),
          ]),
        ),
      ),
    ),
  }),
  Schema.Struct({
    action: Schema.Literal("answer"),
    ...Task,
    content: Schema.String,
    token: Schema.optional(Schema.String),
    outcome: Schema.optional(Schema.Literals(["completed", "failed"])),
  }),
  Schema.Struct({
    action: Schema.Literal("resolve"),
    ...Task,
    answer: Schema.Record(Schema.String, Schema.MutableJson),
    token: Schema.optional(Schema.String),
  }),
])

/** Shared control operations. A run ID always addresses that exact run, including an old candidate. */
export class Operations {
  constructor(
    private readonly member: Client,
    private readonly application: NexusApplication,
    private readonly identity: { workspace: string; agent: string; runner: string },
    private readonly executor?: ExecutorClient,
  ) {}

  private get channels() {
    return this.member === this.application.client
      ? this.application.channels
      : new Channels(this.member.profile.storeEntries)
  }

  private get inbox() {
    return new Inbox(this.member.profile.storeEntries, undefined, async () => (await this.skillDrafts.list()).length)
  }

  private get routines() {
    return new Routines(this.channels)
  }

  private get skillDrafts() {
    return new SkillDrafts(this.member.profile.storeEntries)
  }

  async runs(input: typeof RunsOperation.Type, followed: readonly string[], options: RequestOptions) {
    const page = await this.member
      .workspace(this.identity.workspace)
      .runs.list(
        { limit: 25, order: "desc", attention: input.attention, status: input.status, after: input.after },
        options,
      )
    const runs = new Set(followed)

    return {
      ...page,
      items: page.items.map((row) => ({
        ...row,
        followed:
          runs.has(row.public_id) ||
          (!!row.turn?.conversation_public_id &&
            this.application.lifecycle.followsRun(
              this.identity.workspace,
              row.turn.conversation_public_id,
              row.public_id,
            )),
      })),
    }
  }

  async followerRun(workspace: string, id: string, options: RequestOptions) {
    const run = await this.member.workspace(workspace).run(id).fetch(options)
    return {
      status: run.status,
      attention: run.attention,
      failure_reason: run.failure_reason,
      ...(await this.followerProjection(workspace, run, options)),
    }
  }

  async followerProjection(workspace: string, run: Run, options: RequestOptions) {
    const terminal = ["completed", "failed", "canceled", "timed_out"]
    const awaiting = run.tasks.some((task) => ["awaiting_input", "needs_approval"].includes(task.status))
    const complete =
      terminal.includes(run.turn?.status ?? "") ||
      terminal.includes(run.status) ||
      (run.status === "needs_attention" && !awaiting)
    const until = this.application.until.progress(workspace, run)
    const conversation = run.turn?.conversation_public_id
      ? this.member.workspace(workspace).conversation(run.turn.conversation_public_id)
      : undefined
    const children =
      conversation && run.tasks.some((task) => ["delegation_task", "await_task"].includes(task.kind))
        ? (await conversation.children({ limit: 100 }, options)).items.map((row) => ({
            public_id: row.public_id,
            title: row.title,
            label: row.parent?.label,
            spawn_node_key: row.parent?.spawn_node_key,
            answering_user_public_id: row.answering_user_public_id,
            active_turn_public_id: row.active_turn_public_id,
          }))
        : []
    return {
      complete,
      until,
      until_checks: this.application.until.checks(workspace, run.public_id),
      children,
      delivered_results: run.tasks.flatMap((task) =>
        task.result_delivered_at
          ? [
              {
                run_public_id: run.public_id,
                task_key: task.key,
                delivered_at: task.result_delivered_at,
                sender: task.target?.display_name ?? task.tool_name ?? null,
              },
            ]
          : [],
      ),
    }
  }

  private async activeRuns(workspace: string, options: RequestOptions) {
    const runs: Record<string, InboxRun> = {}
    const space = this.member.workspace(workspace)
    const hosts = this.application.lifecycle.hostsSnapshot().filter((host) => host.workspace === workspace)

    await Promise.all(
      hosts.map(async (host) => {
        const conversation = space.conversation(host.conversation)
        const info = await conversation.fetch(options)

        if (!info.active_turn_public_id) return

        const turn = await conversation.turns.fetch(info.active_turn_public_id, {}, options)
        const run = (turn.running_variant ?? turn.active_variant)?.run_public_id

        if (!run) return
        const current = await space.run(run).fetch(options)

        runs[host.conversation] = {
          run_public_id: run,
          status: current.status,
          turn_status: turn.status,
          attention: current.attention?.reason,
        }
      }),
    )
    return runs
  }

  async command(value: unknown, options: RequestOptions = {}) {
    const input = Schema.decodeUnknownSync(Operation)(value)
    const selected = "workspace" in input ? (input.workspace ?? this.identity.workspace) : this.identity.workspace
    const workspace = this.member.workspace(selected)

    if (input.action === "asks") {
      if (!this.executor) throw new Error("The Nexus executor is disconnected.")
      const page = await this.executor.inbox.list({ limit: 200 }, options)

      return {
        asks: page.items.flatMap((row) => {
          if (row.kind !== "ask" && row.kind !== "approval") return []
          return [
            {
              kind: row.kind,
              workspace_public_id: row.workspace_public_id,
              ...(row.conversation_public_id ? { conversation_public_id: row.conversation_public_id } : {}),
              run_public_id: row.run_public_id,
              task_key: row.task_key,
              ...(row.deadline_at ? { deadline_at: row.deadline_at } : {}),
              ...(row.kind === "ask"
                ? {
                    ...(row.prompt === null ? {} : { prompt: row.prompt }),
                    ...(row.fields === null ? {} : { fields: row.fields }),
                  }
                : {
                    tool_name: row.tool_name,
                    tool_input: row.tool_input,
                    effect_profile: row.effect_profile,
                    ...(row.tool_alias ? { tool_alias: row.tool_alias } : {}),
                    ...(row.target ? { target: row.target } : {}),
                  }),
            },
          ]
        }),
      }
    }
    if (input.action === "run.create")
      return this.application.createRun({ ...input, workspace: selected }, this.member, options)

    if (input.action === "identity") return this.identity
    if (input.action === "terminal.list") return listTerminalRuns(workspace, input.after, options)
    if (input.action === "followers") {
      const conversations = await Promise.all(
        this.application.lifecycle.hostsSnapshot().map(async (host) => ({
          host,
          info: await this.member.workspace(host.workspace).conversation(host.conversation).fetch(options),
        })),
      )
      return Promise.all(
        conversations
          .filter((row) => row.info.side === (input.side === true))
          .map(async ({ host, info }) => {
            const turn = info.active_turn_public_id
              ? await this.member
                  .workspace(host.workspace)
                  .conversation(host.conversation)
                  .turns.fetch(info.active_turn_public_id, {}, options)
              : undefined
            const run = (turn?.running_variant ?? turn?.active_variant)?.run_public_id
            return {
              host_type: "conversation",
              public_id: host.conversation,
              workspace: host.workspace,
              archived: !!info.archived_at,
              side: info.side,
              ...(info.side && { parent: info.source_conversation_public_id }),
              active_turn: info.active_turn_public_id,
              status: turn?.status ?? (info.archived_at ? "archived" : "idle"),
              ...(run && (await this.followerRun(host.workspace, run, options))),
            }
          }),
      )
    }
    if (input.action === "rules")
      return {
        grants: this.application.rules(),
        declared: (await this.member.profile.fetch(options)).configuration?.approval_rules ?? [],
      }
    if (input.action === "adaptations") {
      const prepared = await this.application.prepare()
      const model = input.model ?? prepared.model

      const adaptation = this.application.defaults().adaptations?.(model)
      const catalog = await this.member.models.list(undefined, options).then(
        (rows) => ({ facts: rows.find((row) => row.ref === model) ?? null }),
        (error: unknown) => {
          if (!(error instanceof APIError || error instanceof TransportError)) throw error
          return { facts: null, catalog_error: error.message }
        },
      )

      return { model, configuration: prepared.agent_configuration, adaptations: adaptation, ...catalog }
    }
    if (input.action === "target") {
      const conversation =
        input.host_type === "run"
          ? null
          : await workspace
              .conversation(input.host)
              .fetch(options)
              .catch((error: unknown) => {
                if (error instanceof APIError && error.status === 404 && input.host_type !== "conversation") return null
                throw error
              })
      if (conversation) {
        if (conversation.answering_user_public_id !== this.identity.agent && !input.addressed)
          throw new Error("This conversation belongs to another agent.")
        const turn =
          conversation.active_turn_public_id ??
          (
            await workspace
              .conversation(input.host)
              .turns.list({ before_position: TURN_POSITION_CEILING, limit: 1 }, options)
          ).items.at(-1)?.public_id
        const variants = turn ? (await workspace.conversation(input.host).turns.variants(turn, options)).items : []
        // A regeneration can stream while the preceding completed variant is still selected.
        const variant =
          variants.find((row) => row.status === "running" || row.status === "pending") ??
          variants.find((row) => row.active)

        return {
          workspace: selected,
          conversation: input.host,
          turn: turn ?? null,
          variant: variant?.public_id ?? null,
          run: variant?.run_public_id ?? null,
          ...(variant && !variant.run_public_id ? { status: variant.status, content: variant.content } : {}),
          side: conversation.side,
        }
      }
      const run = await workspace.run(input.host).fetch(options)
      if (
        !input.addressed &&
        run.turn?.conversation_public_id &&
        (await workspace.conversation(run.turn.conversation_public_id).fetch(options)).answering_user_public_id !==
          this.identity.agent
      )
        throw new Error("This run belongs to another agent's conversation.")

      return {
        workspace: selected,
        conversation: run.turn?.conversation_public_id ?? null,
        turn: run.turn?.public_id ?? null,
        variant: null,
        run: input.host,
        side: false,
      }
    }
    if (input.action === "models") return this.member.models.list(undefined, options)
    if (input.action === "providers") return this.member.modelProviders.list(options)
    if (input.action === "open") return this.application.open(input, options)
    if (input.action === "upload")
      return this.member.uploads.create(
        new Blob([Buffer.from(input.content, "base64")], { type: input.mime }),
        input.name,
        options,
      )
    if (input.action === "fetch") {
      const file = await (input.representation === "thumbnail"
        ? this.member.uploads.thumbnail(input.upload, options)
        : input.representation === "preview"
          ? this.member.uploads.preview(input.upload, options)
          : this.member.uploads.bytes(input.upload, options))

      return {
        content: Buffer.from(await new Response(file.body).arrayBuffer()).toString("base64"),
        mime: file.contentType,
      }
    }
    if (input.action === "prompt.show")
      return input.slot
        ? this.member.profile.promptDocuments.read(input.slot, options)
        : this.member.profile.promptDocuments.list(options)
    if (
      input.action === "skills" ||
      input.action === "skill.show" ||
      input.action === "skill.remove" ||
      input.action === "skill.push"
    )
      return skillOperation(this.member, this.identity.workspace, input, options, this.application.environments)
    if (input.action === "call_tool" || input.action === "terminal.open") {
      const runner = (await this.application.runners.list()).runners.find((row) => row.public_id === input.runner)
      if (!runner) throw new Error("The selected runner is unavailable.")
      const created = await workspace.runs.create(
        {
          steps: [
            {
              tool: {
                name: input.action === "terminal.open" ? "terminal" : input.tool,
                key: input.action === "terminal.open" ? "terminal" : "call_tool",
                input: input.action === "terminal.open" ? {} : (input.input ?? {}),
                ...(input.action === "call_tool" ? { timeout_ms: input.timeout ?? 30000 } : {}),
                route: { kind: "runner", runner_executor_public_id: input.runner },
                ...(runner.root
                  ? {
                      executor_context: {
                        "opencode.environment": { root: runner.root, directories: [], anchor: null },
                      },
                    }
                  : {}),
              },
            },
          ],
          approval_mode: input.action === "terminal.open" ? "ask" : "bypass",
          prompt_mechanism: "raw",
          default_runner_executor_public_id: input.runner,
          approval_rules: await this.authorRules(options),
        },
        { ...options, idempotencyKey: input.key },
      )
      const run = workspace.run(created.run.public_id)
      await run.start(options).catch((error: unknown) => {
        if (!(error instanceof Conflict && error.code === "not_startable")) throw error
      })
      if (input.action === "terminal.open") return { run: created.run.public_id, task: "terminal" }

      const info = await run.fetch(options)
      // An unclaimed task stays dispatched until Nexus sweeps its expired deadline.
      return run.waitForToolResult(options).then(
        async (task) => {
          if (task.task.status !== "completed") await run.stop(true, { timeoutMs: 5000 })
          return { public_id: info.public_id, task }
        },
        async (error: unknown) => {
          await run.stop(true, { timeoutMs: 5000 }).catch(() => {})
          throw error
        },
      )
    }
    if (input.action === "conversations") {
      const query = { answering_user_public_id: this.identity.agent, after: input.after, side: input.side }

      return input.archived
        ? workspace.conversations.archived(query, options)
        : workspace.conversations.list(query, options)
    }
    if (input.action === "runs") return this.runs(input, [], options)

    if (input.action === "personal_desk") {
      if (
        this.member !== this.application.client &&
        (await this.member.workspaces.fetch(selected, options)).state !== "active"
      )
        throw new Error("Select an active workspace before opening its Personal Desk.")
      const runner =
        input.attach_runner === true
          ? (input.default_runner_executor_public_id ?? this.identity.runner).trim() || undefined
          : undefined
      const conversation = await this.application.bots.personalDesk(selected, runner, options)

      return {
        conversation:
          this.member === this.application.client
            ? conversation
            : await workspace.conversation(conversation.public_id).fetch(options),
      }
    }
    if (input.action === "inbox") {
      const [overview, activeRuns] = await Promise.all([
        this.application.channels.overview(),
        this.activeRuns(selected, options),
      ])

      return {
        inbox: await this.inbox.partition(
          {
            client: this.member,
            workspace_public_id: selected,
            active_runs: activeRuns,
            desk_public_id: overview.desks[selected],
          },
          options,
        ),
      }
    }
    if (input.action === "inbox.snooze")
      return {
        inbox_entry: await this.inbox.snooze({
          workspace_public_id: selected,
          conversation_public_id: input.conversation,
          until_at: input.until_at,
        }),
      }
    if (input.action === "inbox.done")
      return this.inbox.complete(
        { client: this.member, workspace_public_id: selected, conversation_public_id: input.conversation },
        options,
      )
    if (input.action === "inbox.read")
      return {
        inbox_entry: await this.inbox.markRead({
          workspace_public_id: selected,
          conversation_public_id: input.conversation,
          activity_at: input.activity_at,
        }),
      }
    if (input.action === "channels") {
      const [overview, outbox] = await Promise.all([
        this.channels.overview(),
        workspace.outboxMessages.list({ limit: 30 }, options),
      ])

      return {
        channels: {
          ...overview,
          active_adapters: this.application.channels.registeredPrefixes(),
          outbox_messages: outbox,
        },
      }
    }
    if (input.action === "channels.source") return { source: await this.channels.upsertSource(input) }
    if (input.action === "channels.source.rm") return { removed: await this.channels.removeSource(input.source_key) }
    if (input.action === "channels.attention")
      return { attention_policy: await this.channels.updateAttentionPolicy(input) }
    if (input.action === "channels.ingest")
      return this.channels.ingest({
        client: this.member,
        workspace_public_id: selected,
        source_key: input.source_key,
        external_id: input.external_id,
        thread_key: input.thread_key,
        text: input.text,
        actor_id: input.actor_id,
        actor_kind: input.actor_kind,
        addressed: input.addressed,
        delivery_mode: input.delivery_mode,
        payload: input.payload,
        model: input.model ?? (await this.application.prepare()).model ?? undefined,
        route: (target) => this.application.bots.channelConversation(target, selected, options),
      })
    if (input.action === "channels.outbox.enqueue")
      return this.channels.enqueueReply({
        client: this.member,
        workspace_public_id: selected,
        channel_key: input.channel_key,
        thread_key: input.thread_key,
        body: input.body,
        purpose: input.purpose,
        conversation_public_id: input.conversation,
        proactive: input.proactive,
        metadata: input.metadata,
        idempotency_key: input.idempotency_key,
      })
    if (input.action === "channels.outbox.drain")
      return {
        settlements: await this.application.channels.drainOutbox({
          client: this.member,
          workspace_public_id: selected,
          channel_key: input.channel_key,
          limit: input.limit,
          lease_seconds: input.lease_seconds,
        }),
      }
    if (input.action === "subscriptions")
      return {
        thread_subscriptions: await workspace.conversation(input.conversation).threadSubscriptions.list(options),
      }
    if (input.action === "subscriptions.create")
      return {
        thread_subscription: await workspace
          .conversation(input.conversation)
          .threadSubscriptions.create(
            { source_key: input.source_key, thread_key: input.thread_key, mode: input.mode ?? "active" },
            options,
          ),
      }
    if (input.action === "subscriptions.rm") {
      const door = workspace.conversation(input.conversation).threadSubscriptions
      const subscription =
        input.subscription ??
        (await door.list(options)).find(
          (row) => row.source_key === input.source_key && row.thread_key === input.thread_key,
        )?.public_id

      if (!subscription) throw new Error("No matching thread subscription")
      await door.delete(subscription, options)
      return { deleted: { public_id: subscription } }
    }
    if (input.action === "triggers.handback") {
      const reason = input.reason.trim()
      const trigger = await this.channels.resolveTriggerPublicId({
        workspace_public_id: selected,
        trigger_public_id: input.trigger,
        source_key: input.source_key,
        thread_key: input.thread_key,
        external_id: input.external_id,
      })

      if (!input.conversation || !trigger || reason === "")
        throw new Error(
          "conversation_public_id, trigger_public_id (or external_id/source_key+thread_key) and reason are required",
        )

      const router = input.router ?? (await this.application.bots.personalDesk(selected, undefined, options)).public_id

      return {
        handback: await workspace.triggers.handback(
          trigger,
          {
            conversation_public_id: input.conversation,
            reason,
            router_conversation_public_id: router,
            model: input.model ?? (await this.application.prepare()).model ?? undefined,
          },
          options,
        ),
      }
    }
    if (input.action === "routines") return this.routines.list({ client: this.member, workspace_public_id: selected })
    if (input.action === "routines.create") {
      const created = await this.channels.createEventRoutine({
        name: input.name,
        source_key: input.source_key ?? "*",
        instructions: input.what ?? input.instructions ?? "",
        pattern: input.pattern,
        does: input.does,
        enabled: input.enabled,
      })

      return { routine: { ...created, kind: "event" } }
    }
    if (input.action === "routines.update") {
      if (input.kind === "event") {
        const updated = await this.channels.updateEventRoutine(input.public_id, {
          name: input.name,
          source_key: input.source_key,
          pattern: input.pattern,
          instructions: input.what ?? input.instructions,
          does: input.does,
          enabled: input.enabled,
        })

        return { routine: { ...updated, kind: "event" } }
      }
      if (!input.conversation) throw new Error("Missing conversation_public_id")
      if (input.expected_lock_version === undefined) throw new Error("Missing expected_lock_version")

      const update: UpdateSchedule = { expected_lock_version: input.expected_lock_version }
      const what = input.what ?? input.prompt

      if (input.name !== undefined) update.name = input.name
      if (what !== undefined) update.prompt = preparePrompt(what, input.does ?? "act")
      if (input.rule !== undefined) update.rule = input.rule
      if (input.does !== undefined) update.wake = wakeForDoes(input.does)

      return {
        routine: {
          ...(await workspace.conversation(input.conversation).schedules.update(input.public_id, update, options)),
          kind: "time",
        },
      }
    }
    if (input.action === "routines.toggle") {
      if (input.kind === "event") {
        const updated = await this.channels.updateEventRoutine(input.public_id, { enabled: input.enabled })

        return { routine: { ...updated, kind: "event" } }
      }
      if (!input.conversation) throw new Error("Missing conversation_public_id")

      const schedules = workspace.conversation(input.conversation).schedules
      const row = input.enabled
        ? await schedules.resume(input.public_id, options)
        : await schedules.pause(input.public_id, options)

      return { routine: { ...row, kind: "time" } }
    }
    if (input.action === "routines.rm") {
      if (input.kind === "event") return { removed: await this.channels.removeEventRoutine(input.public_id) }
      if (!input.conversation) throw new Error("Missing conversation_public_id")

      const row = await workspace.conversation(input.conversation).schedules.cancel(input.public_id, options)

      return { routine: { ...row, kind: "time" } }
    }
    if (input.action === "skills.drafts") return { skill_drafts: await this.skillDrafts.list() }
    if (input.action === "skills.drafts.propose")
      return {
        skill_draft: await this.skillDrafts.propose({
          name: input.name,
          scope: input.scope,
          description: input.description,
          content: input.content,
          conversation_public_id: input.conversation,
          workspace_public_id: selected,
        }),
      }
    if (input.action === "skills.drafts.approve") {
      const drafts = this.skillDrafts
      const draft = await drafts.fetch(input.public_id)

      if (input.revision !== draft.revision)
        throw new Error("skill_draft_changed: Refresh and review the current skill draft before approving it")
      const target = draft.workspace_public_id

      if (draft.scope === "workspace" && input.workspace && input.workspace !== target)
        throw new Error("workspace_public_id must match the proposed workspace")
      if (draft.scope === "workspace" && !target)
        throw new Error("workspace_public_id is required to approve a workspace skill")

      const owner = draft.scope === "workspace" && target ? this.member.workspace(target) : this.member.profile
      const collection = (await owner.memoryCollections.list({ default: true }, options)).items[0]

      if (!collection)
        throw new Error("memory_scope_unavailable: The target " + draft.scope + " memory collection is unavailable")

      const documents = this.member.memoryCollections.documents(collection.public_id)
      const path = "skills/" + draft.name
      const existing = (await documents.list(options)).find((row) => row.path === path)
      const written = await documents.write(
        {
          path,
          content: draft.content,
          description: draft.description,
          expected_public_id: existing?.public_id ?? null,
          expected_lock_version: existing?.lock_version ?? null,
        },
        options,
      )

      await drafts.remove(draft.public_id, draft.revision)
      return { memory: written, approved_draft_public_id: draft.public_id }
    }
    if (input.action === "skills.drafts.dismiss") {
      const removed = await this.skillDrafts.remove(input.public_id)

      return { dismissed: { public_id: removed.public_id, name: removed.name, scope: removed.scope } }
    }

    if (input.action === "side")
      return this.application.openSide(
        { ...input, parent: input.conversation, workspace: selected },
        options,
        this.member,
      )

    if ("conversation" in input) {
      const chat = workspace.conversation(input.conversation)
      const info = await chat.fetch(options)

      if (info.answering_user_public_id !== this.identity.agent && !input.addressed)
        throw new Error("This conversation belongs to another agent.")

      if (input.action === "prompt.preview")
        return this.application.preview({ ...input, workspace: selected }, info, options)

      if (input.action === "attach") {
        this.application.lifecycle.adopt(selected, input.conversation)
        return info
      }
      if (input.action === "conversation")
        return { ...info, ingresses: await this.application.bindings(selected, input.conversation) }
      if (input.action === "say")
        return this.application.submit({ ...input, workspace: selected }, this.member, options)
      if (input.action === "result") {
        if (input.input) return chat.inputExecution(input.input).recover(options).then(executionSnapshot)

        const turn =
          info.active_turn_public_id ??
          (await chat.turns.list({ before_position: TURN_POSITION_CEILING, limit: 1 }, options)).items[0]?.public_id
        if (!turn) return null
        const variant = (await chat.turns.variants(turn, options)).items.find((row) => row.active)
        if (!variant) return null

        return chat
          .execution({
            turn_public_id: turn,
            variant_public_id: variant.public_id,
            run_public_id: variant.run_public_id,
          })
          .recover(options)
          .then(executionSnapshot)
      }
      if (input.action === "events") return chat.events({ after: input.after }, options)
      if (input.action === "cost")
        return input.amount === undefined
          ? info
          : chat.update({ lock_version: info.lock_version, cost_limit: input.amount }, options)
      if (input.action === "participants") {
        if (input.default === undefined && input.principal === undefined) return info.access

        const level = Schema.Literals(["full", "read", "none"])
        const entries: AccessEntry[] = info.access.entries
          .filter(
            (row) =>
              row.user_public_id !== input.principal &&
              row.handle !== input.principal &&
              "@" + row.handle !== input.principal,
          )
          .map((row) => ({ user_public_id: row.user_public_id, level: Schema.decodeUnknownSync(level)(row.level) }))
        if (input.principal && !input.remove) {
          if (!input.level) throw new Error("Provide a participant access level.")
          entries.push({
            ...(input.principal.startsWith("@")
              ? { handle: input.principal.slice(1) }
              : { user_public_id: input.principal }),
            level: input.level,
          })
        }

        return chat.setAccess(
          { default: input.default ?? Schema.decodeUnknownSync(level)(info.access.default), entries },
          options,
        )
      }
      if (input.action === "stop") return chat.cancel(options)
      if (input.action === "archive" || input.action === "delete") {
        const result = input.action === "archive" ? await chat.archive(options) : await chat.delete(options)

        await this.application.notify(input.action === "archive" ? "conversation.archived" : "conversation.ended", {
          workspace: selected,
          conversation: input.conversation,
        })
        if (input.action === "delete") await this.application.lifecycle.ended(selected, input.conversation)
        return result
      }
      if (input.action === "unarchive") return chat.unarchive(options)
      if (input.action === "compact") return chat.compact(undefined, options)
      if (input.action === "inputs") return chat.inputs.list(options)
      if (input.action === "input.remove") return chat.inputs.delete(input.input, options)
      if (input.action === "input.reorder") return chat.inputs.reorder([...input.inputs], options)
      if (input.action === "input.edit")
        return chat.inputs.update(
          input.input,
          {
            expected_lock_version: input.version,
            text: input.text,
            delivery_mode: input.delivery,
            deliver_at: input.deliver_at,
            deliver_in: input.deliver_in,
          },
          options,
        )
      if (input.action === "history")
        return chat.history(
          {
            after_position: input.after_position,
            before_position: input.before_position,
            limit: input.limit,
            include_execution: input.include_execution,
            include_tool_outputs: input.include_tool_outputs,
          },
          options,
        )
      if (input.action === "turns") {
        if (input.before_position !== undefined) {
          if (input.after_position !== undefined) throw new Error("Choose one turn cursor.")

          return chat.turns.list(
            { before_position: input.before_position, limit: Math.min(input.limit ?? 100, 100) },
            options,
          )
        }

        const items: TurnPage["items"] = []
        const limit = Math.min(input.limit ?? 1000, 1000)
        let after = input.after_position
        while (items.length < limit) {
          const size = Math.min(limit - items.length, 100)
          const page = await chat.turns.list({ after_position: after, limit: size }, options)
          items.push(...page.items)
          if (page.items.length < size) break

          after = page.items[page.items.length - 1].position
        }

        return {
          items,
          before_position: items[0]?.position ?? null,
          after_position: items.at(-1)?.position ?? null,
          has_more: items.length === limit,
        }
      }
      if (input.action === "fork")
        return chat.fork(
          { turn_public_id: input.turn, variant_public_id: input.variant, title: input.title },
          { ...options, idempotencyKey: input.key },
        )
      if (input.action === "rewind" || input.action === "regenerate") {
        const environments = this.application.environments
        const restoreGuard = environments.restoreGuard.bind(environments)
        if (input.action === "rewind") {
          const bot = info.metadata["opencode.bot"]
          if (bot && bot !== personalBot)
            throw new Error("bot_conversation_required: fork through the Bot's history using bot.fork.")
          await environments.assertHistoryIdle(selected, info)
          return chat.rewind(
            { turn_public_id: input.turn, variant_public_id: input.variant, title: input.title },
            {
              ...options,
              idempotencyKey: input.key,
              restoreCheckpoints: input.restore,
              restoreGuard,
              approvalRules: input.restore === false ? undefined : await this.authorRules(options),
            },
          )
        }

        const submit = (restoration: CheckpointRestoration | { status: "unchanged"; runners: [] }) => {
          const selection = {
            model: input.model ? { model: input.model } : undefined,
            model_selection: input.model_selection,
            fallback_models: input.fallback_models,
          }
          return chat.turns.regenerate(input.turn, selection, { ...options, idempotencyKey: input.key }).then(
            (result) => ({ ...result, restoration }),
            (error: unknown) => {
              if (!(error instanceof Conflict)) throw error
              return {
                turn_public_id: input.turn,
                restoration: { ...restoration, door_refused: error.code ?? error.message },
              }
            },
          )
        }
        const accepted = await chat.turns.regenerationReceipt(input.key, options).catch((error: unknown) => {
          if (error instanceof NotFound) return null

          throw error
        })
        if (accepted) return submit({ status: "unchanged", runners: [] })

        await environments.assertHistoryIdle(selected, info)
        const tail = (await chat.turns.list({ before_position: TURN_POSITION_CEILING, limit: 1 }, options)).items.at(-1)
        if (tail?.public_id !== input.turn)
          throw new Error("Regenerate requires the tail turn; rewind to an earlier turn first.")
        const variant = (await chat.turns.variants(input.turn, options)).items.find((row) => row.active)
        if (variant?.details_pruned_at) throw new Error("Execution details were pruned; start a new turn.")
        if (
          variant?.run_public_id &&
          !["completed", "canceled"].includes((await workspace.run(variant.run_public_id).fetch(options)).status)
        )
          throw new Error("This run is busy or needs attention; retry or stop it first.")

        const restoration: CheckpointRestoration =
          !variant?.runner_effects || variant.runner_effects.status === "untouched"
            ? { status: "untouched", runners: [] }
            : input.restore === false
              ? { status: "kept", runners: [] }
              : await chat.restoreCheckpoints(variant.runner_effects, {
                  ...options,
                  idempotencyKey: input.key + ":restore",
                  restoreGuard,
                  approvalRules: await this.authorRules(options),
                })
        if (!["untouched", "kept", "restored"].includes(restoration.status))
          throw new Error(
            "restore_failed: checkpoint restoration prevented regeneration. " + JSON.stringify(restoration),
          )

        return submit(restoration)
      }
      if (input.action === "turn.request") {
        const variant = (await chat.turns.variants(input.turn, options)).items.find((row) => row.active)
        if (!variant) throw new Error("The turn has no active candidate.")
        return chat.turns.request(input.turn, variant.public_id, options)
      }
      if (input.action === "turn") return chat.turns.fetch(input.turn, undefined, options)
      if (input.action === "turn.delete") return chat.turns.delete(input.turn, options)
      if (input.action === "turn.edit") return chat.turns.edit(input.turn, { text: input.text }, options)
      if (input.action === "variants") return chat.turns.variants(input.turn, options)
      if (input.action === "variant") return chat.turns.variant(input.turn, input.variant, options)
      if (input.action === "activate") return chat.turns.activate(input.turn, input.variant, options)
      if (input.action === "variant.visibility")
        return chat.turns.setVariantViewState(input.turn, input.variant, { concealed: input.concealed }, options)
    }

    if ("run" in input) {
      const run = workspace.run(input.run)
      const info = await run.fetch(options)

      if (info.turn?.conversation_public_id && !input.addressed) {
        const chat = await workspace.conversation(info.turn.conversation_public_id).fetch(options)

        if (chat.answering_user_public_id !== this.identity.agent)
          throw new Error("This run belongs to another agent's conversation.")
      }

      if (input.action === "run.say")
        return run.inputs.create(
          {
            kind: "message",
            text: input.text,
            attachments: input.attachments ? [...input.attachments] : undefined,
            delivery_mode: input.delivery,
          },
          { ...options, idempotencyKey: input.key },
        )
      if (input.action === "run.inputs") return run.inputs.list(options)
      if (input.action === "run.input.remove") return run.inputs.delete(input.input, options)
      if (input.action === "run.input.edit")
        return run.inputs.update(
          input.input,
          { text: input.text, delivery_mode: input.delivery, expected_lock_version: input.version },
          options,
        )
      if (input.action === "run")
        return input.follow ? { ...info, ...(await this.followerProjection(selected, info, options)) } : info
      if (input.action === "run.result")
        return {
          public_id: info.public_id,
          status: info.status,
          task_key: info.deliverable_task_key,
          output: info.deliverable_task_key ? (await run.task(info.deliverable_task_key).fetch(options)).output : null,
        }
      if (input.action === "run.events") return run.events({ after: input.after }, options)
      if (input.action === "append")
        return run.append(
          { steps: input.steps.map(operationStep), resolve: input.resolve, expected_revision: input.expected_revision },
          { ...options, idempotencyKey: input.key },
        )
      if (input.action === "graph") return run.graph(options)
      if (input.action === "phases") return run.phases(options)
      if (input.action === "run.start") return run.start(options)
      if (input.action === "run.resume") return run.resume(options)
      if (input.action === "run.stop") return run.stop(input.force, options)
      if (input.action === "run.pause") return run.pause(input.force, options)
      if (input.action === "run.delete") return run.delete(options)
      if (input.action === "transcript")
        return run.transcript({ before: input.before, prefix: input.prefix, limit: input.limit }, options)

      if (input.action === "retry" || input.action === "abandon") {
        const task = run.task(input.task ?? repairTaskKey(info))

        if (input.action === "abandon") return task.abandon(options)

        return task.retry(
          {
            model: input.model,
            reasoning_effort: input.reasoning_effort,
            reasoning_enabled: input.reasoning_enabled,
          },
          options,
        )
      }
      if ("task" in input) {
        const task = run.task(input.task)

        if (input.action === "terminal.realtime" || input.action === "terminal.answer") {
          if (!info.tasks.some((row) => row.key === input.task && row.tool_name === "terminal"))
            throw new Error("Unknown terminal task.")

          return input.action === "terminal.realtime"
            ? task.realtime(options)
            : task.answerRealtime({ connection_id: input.connection_id, sdp: input.sdp }, options)
        }

        if (input.action === "task") return task.fetch(options)
        if (input.action === "approve") {
          const rule =
            input.always || input.match !== undefined
              ? approvalGrant(await task.fetch(options), input.match)
              : undefined
          const result = await task.approve(options)
          if (!rule) return result

          const grant = {
            rule,
            run: input.run,
            task: input.task,
            conversation: info.turn?.conversation_public_id ?? null,
            granted_at: new Date().toISOString(),
          }
          const outcome = await this.application.grantRule(grant).then(
            (status) => (status === "already" ? { already: true } : grant),
            (error: unknown) => ({
              refused:
                error instanceof APIError && error.code
                  ? error.code
                  : error instanceof Error
                    ? error.message
                    : String(error),
            }),
          )

          return { task: result, grant: outcome }
        }
        if (input.action === "deny") return task.deny(input.reason, options)
        if (input.action === "answer")
          return task.resolve(
            { content: input.content, resolution_token: input.token, outcome: input.outcome },
            options,
          )
        if (input.action === "resolve")
          return task.resolve({ answer: input.answer, resolution_token: input.token }, options)
        if (input.action === "task.cancel") return task.cancel(options)
        if (input.action === "task.compact") return task.compact(options)
        if (input.action === "request") return task.request(options)
      }
    }

    throw new Error("Unknown Nexus operation.")
  }

  private async authorRules(options: RequestOptions) {
    const rules = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          tool: Schema.String,
          verdict: Schema.Literals(["allow", "ask", "deny"]),
          path: Schema.optional(Schema.String),
          match: Schema.optional(Schema.String),
          reason: Schema.optional(Schema.String),
          origin: Schema.optional(Schema.Literals(["model", "author", "kernel"])),
        }),
      ),
    )((await this.member.profile.fetch(options)).configuration?.approval_rules ?? [])
    return rules.map((rule) => ({ ...rule, origin: "author" as const }))
  }
}

function operationStep(value: unknown): Step {
  if (Array.isArray(value)) return value.map(operationStep)

  const record = <F extends Schema.Struct.Fields>(fields: F) =>
    Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.MutableJson)])
  const step = Schema.decodeUnknownSync(
    Schema.Union([
      Schema.Struct({ tool: record({ name: Schema.NonEmptyString }) }),
      Schema.Struct({ model: record({ prompt: Schema.String }) }),
      Schema.Struct({ ask: record({ prompt: Schema.String }) }),
      Schema.Struct({ wait: record({ task: Schema.NonEmptyString }) }),
      record({ parallel: Schema.Array(Schema.MutableJson) }),
    ]),
  )(value)

  return "parallel" in step ? { ...step, parallel: step.parallel.map(operationStep) } : step
}

export * as SubagentJob from "./subagent-job.js"

import { Context, Effect, Layer } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SessionExecution } from "./execution.js"
import { SessionStopTree } from "./stop-tree.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

export interface Interface {
  readonly start: (recovery: Recovery) => Effect.Effect<Job.Info>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentJob") {}

const jobSpec = (
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options?: {
    readonly notificationID?: Job.Background["notificationID"]
    readonly stopTree?: SessionStopTree.Stop
  },
) => {
  const id = recovery.childSessionID
  return {
    id,
    type: "subagent" as const,
    title: recovery.description,
    recovery,
    ...(options?.notificationID === undefined ? {} : { notificationID: options.notificationID }),
    background: true as const,
    cancel: execution.cancelIdleSubagent?.(id, options?.stopTree),
  }
}

export function start(
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options?: {
    readonly notificationID?: Job.Background["notificationID"]
    /** Restart recovery continues the child's interrupted turn. */
    readonly continued?: boolean
    readonly stopTree?: SessionStopTree.Stop
  },
) {
  const id = recovery.childSessionID
  return jobs.start({
    ...jobSpec(execution, recovery, options),
    metadata: options?.notificationID === undefined ? {} : undefined,
    run: Effect.gen(function* () {
      yield* execution.resume(id, { continued: options?.continued })
      // Held work keeps the job running across idle turns until its report is acknowledged or it is cancelled.
      yield* jobs.awaitHeld(id)
      return ""
    }).pipe(SessionStopTree.interruptOnCancel(jobs, id, execution.interrupt)),
  })
}

/** Restores an unclaimed running subagent row after restart as a held job with its existing notification id. */
export function rehydrate(
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options: {
    readonly notificationID: Job.Background["notificationID"]
    readonly stopTree?: SessionStopTree.Stop
  },
) {
  const id = recovery.childSessionID
  return jobs.rehydrate({
    ...jobSpec(execution, recovery, options),
    notificationID: options.notificationID,
    held: true,
    run: jobs.awaitHeld(id).pipe(SessionStopTree.interruptOnCancel(jobs, id, execution.interrupt), Effect.as("")),
  })
}

const make = Effect.gen(function* () {
  const execution = yield* SessionExecution.Service
  const jobs = yield* Job.Service
  const sessions = yield* Session.Service
  const { stopTree } = SessionStopTree.make(sessions, jobs)
  // Jobs outlive the plugin that launched them. Fork with the global context too, rather
  // than retaining the caller's location.
  const context = yield* Effect.context<never>()

  return Service.of({
    start: (recovery) => start(jobs, execution, recovery, { stopTree }).pipe(Effect.setContext(context)),
  })
})

export const layer = Layer.effect(Service, make)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [SessionExecution.node, Job.node, Session.node],
})

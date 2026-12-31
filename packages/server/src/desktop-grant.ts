import { MyTodo } from "@opencode/core/my-todo"
import { desktopIdentity } from "@opencode/thape/sso"
import { randomUUID } from "node:crypto"
import { existsSync, fstatSync, statSync, watch, type FSWatcher } from "node:fs"
import { credential, enrollment, instancePassword, workspaceRoot } from "@opencode/thape/managed"
import { Effect, Latch } from "effect"
import type { Socket } from "node:net"
import { homedir } from "node:os"
import path from "node:path"

import { liteGrant } from "./lite"

const windowMs = 45000
const enrollmentCheckMs = 60_000

type Failure = "denied" | "rejected" | "unavailable" | "mismatch" | "missing"
type State = { status: "verified"; scope: string; instance: string; generation: string } | { status: Failure }

export async function desktopGrant(root: string, instance: string) {
  const windows = process.platform === "win32"
  const adapter = path.join(path.dirname(process.execPath), "sigma-lite", windows ? "sigma-windows.exe" : "sigma-mac")
  const owner = enrollment(root, adapter, homedir())
  const epoch = process.env.SIGMA_LITE_ENROLLMENT
  delete process.env.SIGMA_LITE_ENROLLMENT
  delete process.env.SIGMA_LITE_ROOT
  if (!owner || owner.id !== epoch) throw new Error("Missing managed enrollment")
  const lease = statSync(owner.lease, { bigint: true })
  const inherited = fstatSync(windows ? 0 : 3, { bigint: true })
  if (lease.dev !== inherited.dev || lease.ino !== inherited.ino) throw new Error("Missing account lease")
  const token = credential(adapter, "read", owner.id)
  if (
    process.env.XDG_STATE_HOME !== path.join(root, "state") ||
    process.env.XDG_DATA_HOME !== path.join(workspaceRoot(root), "data") ||
    process.env.XDG_CONFIG_HOME !== path.join(root, "config")
  )
    throw new Error("Invalid managed directories")

  const start = Date.now()
  const verified = await desktopIdentity(token, "serve").catch(() => ({ status: "unavailable" }) as const)
  delete process.env.THAPE_SSO_CLERK_CODE
  if (!owner.current()) throw new Error("Enrollment withdrawn")
  if (verified.status !== "verified" || verified.subject !== owner.subject) {
    if (verified.status !== "unavailable") owner.retire(adapter)
    throw new Error("Corporate verification failed")
  }

  if (Date.now() >= start + windowMs) throw new Error("Initial verification expired")

  const grant = superviseGrant(
    start,
    instance,
    owner.scope,
    verified,
    owner.current,
    () => owner.retire(adapter),
    () => desktopIdentity(token, "verify"),
  )
  const lite = liteGrant(grant, adapter, path.join(root, "state/opencode/service-eric_dev.json"), owner.lease)
  return {
    ...observeEnrollment(root, owner.id, grant),
    lite,
    enrollment: owner.id,
    scope: owner.scope,
    database: owner.database,
    password: instancePassword(token, instance),
    catalog: () => MyTodo.lookup(token, grant),
    ...manageRetirement(root, grant, lite.occupied),
  }
}

export function manageRetirement(root: string, grant: ReturnType<typeof superviseGrant>, occupied: () => boolean) {
  const idle = () =>
    grant.idle(
      () =>
        (existsSync(path.join(root, "stop-idle")) || existsSync(path.join(root, "retire-" + grant.instance))) &&
        !occupied(),
    )
  const retireWhenIdle = Effect.fnUntraced(function* (
    executing: Effect.Effect<boolean>,
    delivering: () => boolean,
    active: Effect.Effect<ReadonlySet<string>>,
  ) {
    // Clear before sampling. A change during a work check stays pending for another pass.
    const changed = grant.changed
    while (!grant.signal.aborted) {
      changed.closeUnsafe()
      const delay = grant.idleDelay()
      if (delay !== undefined && delay > 0) {
        yield* Effect.raceFirst(changed.await, Effect.sleep(delay))
        continue
      }
      if (!idle() || (yield* executing) || delivering() || (yield* active).size) {
        yield* changed.await
        continue
      }
      // Re-read the markers and seal admission synchronously. Grant loss owns shutdown.
      if (idle() && !changed.isOpen()) {
        grant.dispose()
        return
      }
      yield* changed.await
    }
  })
  return { idle, retireWhenIdle }
}

export function observeEnrollment(
  root: string,
  id: string,
  grant: ReturnType<typeof superviseGrant>,
  options: { open: () => FSWatcher; now: () => number; wall?: () => number } = {
    open: () => watch(root, { recursive: false }),
    now: () => performance.now(),
  },
) {
  const directory = path.basename(root).toLowerCase()
  const cleanup = "cleanup-" + id.toLowerCase()
  const stop = "retire-" + grant.instance.toLowerCase()
  let watcher: FSWatcher | undefined
  const close = () => {
    const previous = watcher
    watcher = undefined
    previous?.close()
  }
  grant.signal.addEventListener("abort", close, { once: true })

  function arm(retry: boolean) {
    if (grant.signal.aborted) return
    close()
    try {
      const next = options.open()
      next.on("change", (_, name) => {
        if (watcher !== next) return
        // Some platforms report only the destination or the directory itself.
        const file = name?.toString().toLowerCase()
        const ambiguous = !file || file === "." || file === directory || file.includes("~")
        if (ambiguous || file.startsWith("enrolled-") || file === cleanup) grant.read()
        if (ambiguous || file === "stop-idle" || file === stop) grant.changed.openUnsafe()
      })
      watcher = next
      const lost = () => {
        if (watcher !== next) return
        if (retry) return arm(false)
        grant.dispose()
      }
      next.on("error", lost)
      next.once("close", lost)
      // Close the gap between verification and registration, including on resume.
      grant.read()
      grant.changed.openUnsafe()
    } catch {
      grant.dispose()
    }
  }
  arm(true)
  if (grant.signal.aborted) throw new Error("Managed enrollment unavailable")
  // The existing ownership cycle supplies the wake-up. Only a clock jump
  // or a missed cycle needs a new watch. Ordinary events never defer the deadline.
  let due = options.now() + enrollmentCheckMs
  const wallTime = options.wall ?? Date.now
  let last = wallTime()
  const onRegistrationCheck = (intervalMs: number) => {
    if (grant.signal.aborted) return
    const now = options.now()
    const wall = wallTime()
    const resume = wall < last || wall - last > 2 * intervalMs
    last = wall
    if (resume || now >= due) {
      due = now + enrollmentCheckMs
      if (resume) {
        arm(true)
        grant.reschedule()
        return
      }
      grant.read()
    }
    // Recover missed markers, Lite death and completed work only once grace permits exit.
    if (!grant.signal.aborted && grant.idleDelay() === 0) grant.changed.openUnsafe()
  }
  return { ...grant, onRegistrationCheck }
}

type Identity = Awaited<ReturnType<typeof desktopIdentity>>

export function superviseGrant(
  start: number,
  instance: string,
  scope: string,
  verified: { subject: string; hidden: readonly string[] },
  current: () => boolean,
  retire: () => void,
  verify: () => Promise<Identity>,
) {
  const hidden = JSON.stringify(verified.hidden)
  const generation = randomUUID()
  const loss = new AbortController()
  const changed = Latch.makeUnsafe(true)
  let failure: Failure | undefined
  const lock = (status: Failure) => {
    failure = status
    loss.abort()
    if (status === "denied" || status === "rejected" || status === "mismatch") {
      try {
        if (current()) retire()
      } catch {
        // Withdrawal quarantines the marker or leaves credential cleanup for Logout.
      }
    }
    return { status }
  }
  const read = (): State => {
    if (failure) return { status: failure }
    try {
      if (loss.signal.aborted || !current()) return lock("missing")
    } catch {
      return lock("missing")
    }
    if ((tunnel || clients.size) && Date.now() >= remoteUntil) disconnect()
    return { status: "verified", scope, instance, generation }
  }

  // Paired and password clients can stream past a request boundary. Cut those
  // sockets and the tunnel at the last online deadline, leaving local relays up.
  const clients = new Set<Socket>()
  let remoteUntil = start + windowMs
  let due = start + 30000
  let tunnel: { close: () => void } | undefined
  let pending: Promise<State> | undefined
  let timer: NodeJS.Timeout | undefined
  function disconnect() {
    clearTimeout(timer)
    const previous = tunnel
    tunnel = undefined
    clients.forEach((socket) => socket.destroy())
    clients.clear()
    previous?.close()
  }
  loss.signal.addEventListener("abort", disconnect, { once: true })

  // While verification is pending, the hard cutoff still owns a timer.
  function reschedule() {
    clearTimeout(timer)
    if (loss.signal.aborted || (!tunnel && !clients.size)) return
    const deadline = tunnel && !pending ? Math.min(due, remoteUntil) : remoteUntil
    timer = setTimeout(
      () => {
        if (loss.signal.aborted || (!tunnel && !clients.size)) return
        const now = Date.now()
        if (now >= remoteUntil) return disconnect()
        if (tunnel && !pending && now >= due) void renew(tunnel)
        reschedule()
      },
      Math.max(0, deadline - Date.now()),
    ).unref()
  }

  const remoteValid = () => read().status === "verified" && Date.now() < remoteUntil
  const allowClient = (socket: Socket) => {
    if (!remoteValid()) return false
    if (!clients.has(socket)) {
      clients.add(socket)
      socket.once("close", () => {
        if (clients.delete(socket) && !clients.size) reschedule()
      })
      if (clients.size === 1) reschedule()
    }
    return true
  }

  const check = async (source?: typeof tunnel): Promise<State> => {
    const previous = read()
    if (previous.status !== "verified") return previous
    const started = Date.now()
    const next = await verify().catch(() => ({ status: "unavailable" }) as const)
    const latest = read()
    if (latest.status !== "verified") return latest
    if (next.status === "unavailable") {
      if (source && source === tunnel) due = Date.now() + 2000
      return next
    }
    if (next.status !== "verified") return lock(next.status)
    if (next.subject !== verified.subject) return lock("mismatch")
    if (JSON.stringify(next.hidden) !== hidden) return lock("denied")
    if (Date.now() >= started + windowMs) return { status: "unavailable" }
    // A late check may authorize a local attach, never a lapsed or replaced tunnel.
    if (source && source !== tunnel) return latest
    if (started < remoteUntil && Date.now() >= remoteUntil) return latest
    remoteUntil = started + windowMs
    due = started + 30000
    return latest
  }
  const renew = (source?: typeof tunnel) => {
    if (pending) return pending
    pending = check(source).finally(() => {
      pending = undefined
      reschedule()
      changed.openUnsafe()
    })
    changed.openUnsafe()
    return pending
  }

  const watchTunnel = (close: () => void) => {
    if (!remoteValid()) return close()
    const previous = tunnel
    const active = { close }
    tunnel = active
    previous?.close()
    reschedule()
    return () => {
      if (tunnel !== active) return
      tunnel = undefined
      reschedule()
    }
  }

  // The per-service secret lets the same host resume after a reset without
  // retaining disconnected hosts or turning a local reconnect into a login.
  const secret = randomUUID()
  const starting = new Map<string, { timer: NodeJS.Timeout; expires: number; claimed: boolean }>()
  const attached = new Map<string, string>()
  let departed: number | undefined

  // Keep admission protected between shared verification settling and reservation creation.
  let opening = 0
  const attach = async () => {
    opening++
    try {
      const result = await renew()
      if (result.status !== "verified") return result
      const latest = read()
      if (latest.status !== "verified") return latest
      const id = randomUUID()
      const attachment = id + "." + instancePassword(secret, id)
      // Cover Lite's 24s startup budget on a warm owner, including opening retries.
      // An owner that has never reached ready still gets just its original 30s.
      starting.set(attachment, {
        expires: performance.now() + 25000,
        timer: setTimeout(() => {
          if (starting.delete(attachment)) changed.openUnsafe()
        }, 25000).unref(),
        claimed: false,
      })
      return { ...latest, attachment }
    } finally {
      opening--
      changed.openUnsafe()
    }
  }

  const present = (attachment: string, expected: string) => {
    if (expected !== generation || read().status !== "verified") return
    const id = attachment.slice(0, 36)
    if (attachment !== id + "." + instancePassword(secret, id)) return
    const attempt = randomUUID()
    attached.set(attachment, attempt)
    changed.openUnsafe()
    return {
      attempt,
      release: () => {
        if (attached.get(attachment) !== attempt) return
        attached.delete(attachment)
        if (!attached.size) departed = Date.now()
        changed.openUnsafe()
      },
    }
  }

  // Registering a stream doesn't prove its acknowledgement reached the host.
  // Only the current opening can retire the original, non-renewable reservation.
  const confirm = (attachment: string, expected: string, attempt: string) => {
    if (expected !== generation || read().status !== "verified" || attached.get(attachment) !== attempt) return false
    clearTimeout(starting.get(attachment)?.timer)
    if (starting.delete(attachment)) changed.openUnsafe()
    return true
  }

  loss.signal.addEventListener(
    "abort",
    () => {
      starting.forEach((entry) => clearTimeout(entry.timer))
      starting.clear()
      attached.clear()
      changed.openUnsafe()
    },
    { once: true },
  )

  const idleDelay = () => {
    if (loss.signal.aborted || pending || opening || attached.size || (departed !== undefined && starting.size)) return
    // Strictly greater than the original grace, even at exact millisecond equality.
    const first = departed === undefined ? start + 30001 : departed + 5001
    return Math.max(0, first - Date.now())
  }
  const idle = (stopping: () => boolean) => idleDelay() === 0 && (departed === undefined || stopping())
  return {
    instance,
    changed,
    idleDelay,
    read,
    renew: attach,
    claim(attachment: string) {
      const entry = starting.get(attachment)
      if (!entry || entry.claimed || attached.has(attachment) || performance.now() >= entry.expires) return
      entry.claimed = true
      return entry.expires
    },
    allowClient,
    watchTunnel,
    reschedule,
    remoteValid,
    verifyRemote: async () => (await renew()).status === "verified" && remoteValid(),
    present,
    confirm,
    idle,
    signal: loss.signal,
    dispose: () => loss.abort(),
  }
}

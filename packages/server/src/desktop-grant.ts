import { MyTodo } from "@opencode/core/my-todo"
import { desktopIdentity } from "@opencode/thape/sso"
import { randomUUID } from "node:crypto"
import { existsSync, fstatSync, statSync } from "node:fs"
import { credential, enrollment, instancePassword, workspaceRoot } from "@opencode/thape/managed"
import type { Socket } from "node:net"
import { homedir } from "node:os"
import path from "node:path"

import { liteGrant } from "./lite"

const windowMs = 45000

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
    ...grant,
    lite,
    enrollment: owner.id,
    scope: owner.scope,
    database: owner.database,
    password: instancePassword(token, instance),
    catalog: () => MyTodo.lookup(token, grant),
    idle: () =>
      grant.idle(
        () =>
          (existsSync(path.join(root, "stop-idle")) || existsSync(path.join(root, "retire-" + instance))) &&
          !lite.occupied(),
      ),
  }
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
  let failure: Failure | undefined
  const lock = (status: Failure) => {
    failure = status
    loss.abort()
    if ((status === "denied" || status === "rejected" || status === "mismatch") && current()) {
      try {
        retire()
      } catch {
        // Withdrawal quarantines the marker or leaves credential cleanup for Logout.
      }
    }
    return { status }
  }
  const read = (): State => {
    if (failure) return { status: failure }
    if (loss.signal.aborted || !current()) return lock("missing")
    return { status: "verified", scope, instance, generation }
  }

  // Paired and password clients can stream past a request boundary. Cut those
  // sockets and the tunnel at the last online deadline, leaving local relays up.
  const clients = new Set<Socket>()
  let remoteUntil = start + windowMs
  let due = start + 30000
  let tunnel: (() => void) | undefined
  const disconnect = () => {
    clients.forEach((socket) => socket.destroy())
    clients.clear()
    tunnel?.()
    tunnel = undefined
  }
  const remoteValid = () => Date.now() < remoteUntil && read().status === "verified"
  const allowClient = (socket: Socket) => {
    if (!remoteValid()) return false
    if (!clients.has(socket)) {
      clients.add(socket)
      socket.once("close", () => clients.delete(socket))
    }
    return true
  }

  const check = async (): Promise<State> => {
    const previous = read()
    if (previous.status !== "verified") return previous
    const started = Date.now()
    const next = await verify().catch(() => ({ status: "unavailable" }) as const)
    const latest = read()
    if (latest.status !== "verified") return latest
    if (next.status === "unavailable") return next
    if (next.status !== "verified") return lock(next.status)
    if (next.subject !== verified.subject) return lock("mismatch")
    if (JSON.stringify(next.hidden) !== hidden) return lock("denied")
    if (Date.now() >= started + windowMs) return { status: "unavailable" }
    if (Date.now() >= remoteUntil) {
      disconnect()
      // A late renewal cannot reopen a lapsed tunnel or its streams.
      if (started < remoteUntil) return latest
    }
    remoteUntil = started + windowMs
    due = started + 30000
    return latest
  }
  let pending: Promise<State> | undefined
  const renew = () =>
    (pending ??= check().finally(() => {
      pending = undefined
    }))

  // Only an explicitly enabled tunnel retains the online renewal and retry policy.
  const watchTunnel = (close: () => void) => {
    if (!remoteValid()) return close()
    tunnel = close
    return () => {
      if (tunnel === close) tunnel = undefined
    }
  }
  const monitor = setInterval(() => {
    if (read().status !== "verified" || (!tunnel && clients.size === 0)) return
    const now = Date.now()
    if (now >= remoteUntil) return disconnect()
    if (!tunnel || pending || now < due) return
    void renew().then((result) => {
      if (result.status === "unavailable") due = Date.now() + 2000
    })
  }, 100)
  loss.signal.addEventListener(
    "abort",
    () => {
      clearInterval(monitor)
      disconnect()
    },
    { once: true },
  )
  // The per-service secret lets the same host resume after a reset without
  // retaining disconnected hosts or turning a local reconnect into a login.
  const secret = randomUUID()
  const starting = new Map<string, { timer: NodeJS.Timeout; expires: number; claimed: boolean }>()
  const attached = new Map<string, string>()
  let departed: number | undefined

  const attach = async () => {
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
      timer: setTimeout(() => starting.delete(attachment), 25000).unref(),
      claimed: false,
    })
    return { ...latest, attachment }
  }

  const present = (attachment: string, expected: string) => {
    if (expected !== generation || read().status !== "verified") return
    const id = attachment.slice(0, 36)
    if (attachment !== id + "." + instancePassword(secret, id)) return
    const attempt = randomUUID()
    attached.set(attachment, attempt)
    return {
      attempt,
      release: () => {
        if (attached.get(attachment) !== attempt) return
        attached.delete(attachment)
        if (!attached.size) departed = Date.now()
      },
    }
  }

  // Registering a stream doesn't prove its acknowledgement reached the host.
  // Only the current opening can retire the original, non-renewable reservation.
  const confirm = (attachment: string, expected: string, attempt: string) => {
    if (expected !== generation || read().status !== "verified" || attached.get(attachment) !== attempt) return false
    clearTimeout(starting.get(attachment)?.timer)
    starting.delete(attachment)
    return true
  }

  loss.signal.addEventListener(
    "abort",
    () => {
      starting.forEach((entry) => clearTimeout(entry.timer))
      starting.clear()
      attached.clear()
    },
    { once: true },
  )

  const idle = (stopping: () => boolean) =>
    !pending &&
    !attached.size &&
    (departed === undefined ? Date.now() - start > 30000 : !starting.size && Date.now() - departed > 5000 && stopping())
  return {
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
    remoteValid,
    verifyRemote: async () => (await renew()).status === "verified" && remoteValid(),
    present,
    confirm,
    idle,
    signal: loss.signal,
    dispose: () => loss.abort(),
  }
}

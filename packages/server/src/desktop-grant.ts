import { MyTodo } from "@opencode/core/my-todo"
import { desktopIdentity } from "@opencode/thape/sso"
import { randomUUID } from "node:crypto"
import { existsSync, fstatSync, statSync } from "node:fs"
import { credential, enrollment, instancePassword, workspaceRoot } from "@opencode/thape/managed"
import { homedir } from "node:os"
import path from "node:path"

type Failure = "denied" | "rejected" | "expired" | "unavailable" | "mismatch" | "missing"
type State =
  | { status: "verified"; scope: string; expires: number; instance: string; generation: string }
  | { status: Failure }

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

  if (Date.now() >= start + 45000) throw new Error("Initial verification expired")

  const grant = superviseGrant(
    start,
    instance,
    owner.scope,
    verified,
    owner.current,
    () => owner.retire(adapter),
    () => desktopIdentity(token, "verify"),
  )
  return {
    ...grant,
    enrollment: owner.id,
    scope: owner.scope,
    database: owner.database,
    password: instancePassword(token, instance),
    catalog: () => MyTodo.lookup(token, grant),
    idle: () =>
      grant.idle(() => existsSync(path.join(root, "stop-idle")) || existsSync(path.join(root, "retire-" + instance))),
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
  let state: State = { status: "verified", scope, instance, generation, expires: start + 45000 }
  const loss = new AbortController()
  const lock = (status: Failure) => {
    state = { status }
    loss.abort()
    // Expiration ends this service's authority, not the employee's SSO session.
    if ((status === "denied" || status === "rejected" || status === "mismatch") && current()) {
      try {
        retire()
      } catch {
        // Withdrawal quarantines the marker or leaves credential cleanup for Logout.
        return state
      }
    }
    return state
  }
  const read = (): State => {
    if (state.status !== "verified") return state
    if (Date.now() >= state.expires) return lock("expired")
    if (loss.signal.aborted || !current()) return lock("missing")
    return state
  }
  const check = async (): Promise<State> => {
    const previous = read()
    if (previous.status !== "verified") return previous
    const started = Date.now()
    const next = await verify().catch(() => ({ status: "unavailable" }) as const)
    if (read() !== previous) return state
    if (next.status === "unavailable") {
      // A new attachment needs a fresh check. Existing displays may use only
      // the remainder of their original grant while the service retries.
      return { status: "unavailable" }
    }
    if (next.status !== "verified") return lock(next.status)
    if (next.subject !== verified.subject) return lock("mismatch")
    if (JSON.stringify(next.hidden) !== hidden) return lock("denied")
    state = { ...previous, expires: started + 45000 }
    return state
  }
  let pending: Promise<State> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  const renew = () =>
    (pending ??= check().then((result) => {
      pending = undefined
      clearTimeout(retry)
      if (!loss.signal.aborted && result.status === "unavailable") retry = setTimeout(renew, 2000)
      return result
    }))
  const monitor = setInterval(read, 100)
  const renewal = setInterval(renew, 30000)
  function dispose() {
    clearInterval(monitor)
    clearInterval(renewal)
    clearTimeout(retry)
  }
  loss.signal.addEventListener("abort", dispose, { once: true })
  // Only a ready desktop renews presence. A contender whose launcher
  // disappeared during startup must not become a permanent background owner.
  let last: number | undefined
  const pulse = (starting = false) => {
    if (starting && last === undefined) return
    last = Date.now()
  }
  // A verified attach needs time to start its first heartbeat. A periodic
  // renewal alone must never extend presence or claim an abandoned service.
  const attach = async () => {
    const result = await renew()
    if (result.status === "unavailable") return result
    const latest = read()
    if (latest.status === "verified") pulse(true)
    return latest
  }
  const idle = (stopping: () => boolean) =>
    !pending && (last === undefined ? Date.now() - start > 30000 : Date.now() - last > 5000 && stopping())
  return { read, renew: attach, pulse, idle, signal: loss.signal, dispose: () => loss.abort() }
}

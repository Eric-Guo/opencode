import { MyTodo } from "@opencode/core/my-todo"
import { desktopIdentity } from "@opencode/thape/sso"
import { randomUUID } from "node:crypto"
import { existsSync, fstatSync, statSync } from "node:fs"
import { credential, enrollment, instancePassword } from "@opencode/thape/managed"
import { homedir } from "node:os"
import path from "node:path"

type Failure = "denied" | "expired" | "unavailable" | "mismatch" | "missing"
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
    process.env.XDG_DATA_HOME !== path.join(root, "data") ||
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

  const hidden = JSON.stringify(verified.hidden)
  const generation = randomUUID()
  let state: State = { status: "verified", scope: owner.scope, instance, generation, expires: start + 45000 }
  const loss = new AbortController()
  const lock = (status: Failure) => {
    state = { status }
    loss.abort()
    // Retirement already revoked the grant. Leave a failed deletion for explicit logout.
    if (owner.current()) {
      try {
        owner.retire(adapter)
      } catch {
        return state
      }
    }
    return state
  }
  const read = (): State => {
    if (state.status !== "verified") return state
    if (Date.now() >= state.expires) return lock("expired")
    if (!owner.current()) return lock("missing")
    return state
  }
  const check = async () => {
    const previous = read()
    if (previous.status !== "verified") return
    const started = Date.now()
    const next = await desktopIdentity(token, "verify").catch(() => ({ status: "unavailable" }) as const)
    if (read() !== previous) return
    if (next.status !== "verified") return lock(next.status === "rejected" ? "denied" : next.status)
    if (next.subject !== owner.subject) return lock("mismatch")
    if (JSON.stringify(next.hidden) !== hidden) return lock("denied")
    state = { ...previous, expires: started + 45000 }
  }
  // An attaching desktop and the timer can share one in-flight check.
  let pending: Promise<void | State> | undefined
  const renew = () =>
    (pending ??= check().finally(() => {
      pending = undefined
    }))
  const monitor = setInterval(read, 100)
  const renewal = setInterval(renew, 30000)
  function dispose() {
    clearInterval(monitor)
    clearInterval(renewal)
  }
  loss.signal.addEventListener("abort", dispose, { once: true })
  const catalog = () => MyTodo.lookup(token, { read, signal: loss.signal })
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
    await renew()
    if (read().status === "verified") pulse(true)
  }
  const idle = () =>
    !pending &&
    (last === undefined
      ? Date.now() - start > 30000
      : Date.now() - last > 5000 &&
        (existsSync(path.join(root, "stop-idle")) || existsSync(path.join(root, "retire-" + instance))))
  return {
    scope: owner.scope,
    database: owner.database,
    password: instancePassword(token, instance),
    read,
    renew: attach,
    pulse,
    idle,
    signal: loss.signal,
    dispose,
    catalog,
  }
}

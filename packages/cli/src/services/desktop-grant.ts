import { MyTodo } from "@opencode/core/my-todo"
import { desktopIdentity } from "@opencode/thape/sso"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"

const binding = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      subject: Schema.String,
      scope: Schema.String.check(Schema.isUUID()),
    }),
  ),
)

type Failure = "denied" | "expired" | "unavailable" | "mismatch" | "missing"
type State =
  | { status: "verified"; scope: string; expires: number; instance: string; generation: string }
  | { status: Failure }

export async function desktopGrant(root: string, instance: string) {
  const token = process.env.THAPE_SSO_BEARER_API_KEY
  delete process.env.THAPE_SSO_BEARER_API_KEY
  delete process.env.SIGMA_LITE_ROOT
  if (!token) throw new Error("Missing corporate sign-in")
  if (
    process.env.XDG_STATE_HOME !== path.join(root, "state") ||
    process.env.XDG_DATA_HOME !== path.join(root, "data") ||
    process.env.XDG_CONFIG_HOME !== path.join(root, "config")
  )
    throw new Error("Invalid managed directories")

  const owner = binding(readFileSync(path.join(root, "owner"), "utf8"))
  const receipt = path.join(root, "employee")
  function current() {
    try {
      return readFileSync(receipt, "utf8")
    } catch {
      return ""
    }
  }
  const employee = current()
  if (!employee || employee !== owner.subject) throw new Error("Missing employee confirmation")
  const start = Date.now()
  const verified = await desktopIdentity(token, "serve").catch(() => ({ status: "unavailable" }) as const)
  delete process.env.THAPE_SSO_CLERK_CODE
  if (verified.status !== "verified") throw new Error("Corporate verification " + verified.status)
  if (verified.subject !== employee || current() !== employee) throw new Error("Employee mismatch")

  const hidden = JSON.stringify(verified.hidden)
  const generation = randomUUID()
  let state: State = { status: "verified", scope: owner.scope, instance, generation, expires: start + 45000 }
  const loss = new AbortController()
  function lock(status: Failure) {
    state = { status }
    loss.abort()
    return state
  }
  function read(): State {
    if (state.status !== "verified") return state
    if (Date.now() >= state.expires) return lock("expired")
    const active = current()
    if (!active) return lock("missing")
    if (active !== employee) return lock("mismatch")
    return state
  }
  const renew = async () => {
    const previous = read()
    if (previous.status !== "verified") return
    const started = Date.now()
    const next = await desktopIdentity(token, "verify").catch(() => ({ status: "unavailable" }) as const)
    if (read() !== previous) return
    if (next.status !== "verified") return lock(next.status === "rejected" ? "denied" : next.status)
    if (next.subject !== employee) return lock("mismatch")
    if (JSON.stringify(next.hidden) !== hidden) return lock("denied")
    state = { ...previous, expires: started + 45000 }
  }
  const monitor = setInterval(read, 100)
  const renewal = setInterval(renew, 30000)
  function dispose() {
    clearInterval(monitor)
    clearInterval(renewal)
  }
  loss.signal.addEventListener("abort", dispose, { once: true })
  const catalog = () => MyTodo.lookup(token, { read, signal: loss.signal })
  return { scope: owner.scope, read, signal: loss.signal, dispose, catalog }
}

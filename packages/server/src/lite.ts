// Private managed transport. A reservation can be exchanged once, by the
// authenticated launcher, for authority usable only on the child's sockets.
import { peer, processIdentity } from "@opencode/thape/desktop-client"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { lstatSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import type { superviseGrant } from "./desktop-grant"

type Grant = ReturnType<typeof superviseGrant>
type Handle = NonNullable<ReturnType<Grant["present"]>>
type Holder = {
  pid: number
  identity: string
  attachment: string
  proof: string
  state: { phase: "preparing"; permission: string; expires: number } | { phase: "active" }
  presence?: { handle: Handle; socket: Socket }
  expiry?: NodeJS.Timeout
  departure?: NodeJS.Timeout
  sockets: Set<Socket>
}

function equal(left: string, right: string) {
  const bytes = Buffer.from(left)
  const expected = Buffer.from(right)
  return bytes.length === expected.length && timingSafeEqual(bytes, expected)
}

export function liteGrant(grant: Grant, adapter: string, registration: string, lease: string) {
  let holder: Holder | undefined
  const leaseID = lstatSync(lease, { bigint: true }).ino
  let registered: bigint | undefined

  function current() {
    const file = lstatSync(registration, { bigint: true, throwIfNoEntry: false })
    const lock = lstatSync(lease, { bigint: true, throwIfNoEntry: false })
    if (!file?.isFile() || !lock?.isFile() || lock.ino !== leaseID) return false
    registered ??= file.ino
    return file.ino === registered && grant.read().status === "verified"
  }

  function retire(client: Holder) {
    if (client !== holder) return
    holder = undefined
    clearTimeout(client.expiry)
    clearTimeout(client.departure)
    client.presence?.handle.release()
    client.presence = undefined
    client.sockets.forEach((socket) => socket.destroy())
    grant.changed.openUnsafe()
  }

  grant.signal.addEventListener(
    "abort",
    () => {
      if (holder) retire(holder)
    },
    { once: true },
  )

  // Parentage proves startup provenance only. macOS reparents the child
  // when the launcher exits, leaving its birth time and image unchanged.
  function processKey(identity: string) {
    return identity.slice(identity.indexOf(" ") + 1)
  }

  // An inconclusive observation cannot free a live profile.
  function occupied() {
    const client = holder
    if (!client) return false
    if (client.presence && !client.presence.socket.destroyed) return true
    const identity = processIdentity(adapter, client.pid)
    if (identity === undefined || (identity !== null && processKey(identity) === client.identity)) return true
    retire(client)
    return false
  }

  async function bind(request: IncomingMessage) {
    const headers = request.headers
    const pid = Number(headers["x-sigma-child"])
    const launcher = Number(headers["x-sigma-launcher"])
    const attachment = headers["x-sigma-attachment"]
    const state = grant.read()
    if (
      state.status !== "verified" ||
      headers["x-sigma-generation"] !== state.generation ||
      typeof attachment !== "string" ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      !Number.isSafeInteger(launcher) ||
      launcher <= 1 ||
      !current() ||
      !(await peer(adapter, launcher, request.socket)) ||
      request.socket.destroyed ||
      occupied()
    )
      return
    const identity = processIdentity(adapter, pid)
    const parent = process.platform === "win32" ? Number(headers["x-sigma-helper"]) : launcher
    if (
      !identity ||
      !identity.startsWith(parent + " ") ||
      Buffer.from(identity).toString("base64url") !== headers["x-sigma-image"] ||
      !current()
    )
      return
    const expires = grant.claim(attachment)
    if (!expires) return
    const permission = randomBytes(32).toString("hex")
    const proof = randomBytes(32).toString("hex")
    const client: Holder = {
      pid,
      identity: processKey(identity),
      attachment,
      proof,
      state: { phase: "preparing", permission, expires },
      sockets: new Set(),
    }
    holder = client
    grant.changed.openUnsafe()
    client.expiry = setTimeout(
      () => {
        if (client.state.phase === "preparing") retire(client)
      },
      Math.max(0, Math.ceil(expires - performance.now())),
    ).unref()
    return { ...state, proof, permission }
  }

  async function admit(request: IncomingMessage) {
    const client = holder
    const socket = request.socket
    const state = grant.read()
    if (
      !client ||
      state.status !== "verified" ||
      !current() ||
      !equal(request.headers.authorization ?? "", "Lite " + client.proof + "." + state.scope + "." + state.generation)
    )
      return
    if (!client.sockets.has(socket)) {
      if (!(await peer(adapter, client.pid, socket)) || socket.destroyed || client !== holder) return
      const identity = processIdentity(adapter, client.pid)
      if (identity === undefined) return null
      if (!identity || processKey(identity) !== client.identity || !current()) return
      client.sockets.add(socket)
      socket.once("close", () => client.sockets.delete(socket))
    }
    if (client.state.phase === "preparing" && performance.now() >= client.state.expires) return
    const connected = () => holder === client && !!client.presence && !client.presence.socket.destroyed && current()
    const live = () => client.state.phase === "active" && connected()
    return {
      live,
      check: () => (client.state.phase === "active" && holder === client && current() ? state : undefined),
      present() {
        if (holder !== client || connected() || !current()) return
        const handle = grant.present(client.attachment, state.generation)
        if (!handle) return
        clearTimeout(client.departure)
        client.presence = { handle, socket }
        return {
          attempt: handle.attempt,
          release() {
            if (client.presence?.handle === handle) {
              client.presence = undefined
              client.departure = setTimeout(() => {
                if (client === holder && !client.presence) occupied()
              }, 250).unref()
            }
            handle.release()
          },
        }
      },
      confirm: (attempt: string) => live() && grant.confirm(client.attachment, state.generation, attempt),
      activate(permission: string, attempt: string) {
        if (
          client.state.phase !== "preparing" ||
          !connected() ||
          client.presence?.handle.attempt !== attempt ||
          !equal(permission, client.state.permission) ||
          performance.now() >= client.state.expires
        )
          return
        clearTimeout(client.expiry)
        client.state = { phase: "active" }
        return state
      },
    }
  }
  return { bind, admit, occupied }
}

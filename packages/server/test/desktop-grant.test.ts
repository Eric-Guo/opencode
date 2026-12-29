import { afterEach, expect, jest, test } from "bun:test"
import { Socket } from "node:net"
import { superviseGrant } from "../src/desktop-grant"

afterEach(() => jest.useRealTimers())

const verified = { status: "verified" as const, subject: "employee", hidden: [] }

test("local reads survive an outage without online renewal or retry, but each new attach must verify", async () => {
  jest.useFakeTimers()
  const start = Date.now()
  let attempts = 0
  let retired = false
  const grant = superviseGrant(
    start,
    "instance",
    "scope",
    verified,
    () => true,
    () => {
      retired = true
    },
    async () => (++attempts === 1 ? { status: "unavailable" } : verified),
  )
  try {
    const original = grant.read()
    if (original.status !== "verified") throw new Error("Expected an initial grant")
    jest.advanceTimersByTime(30000)
    expect(attempts).toBe(0)
    expect(await grant.renew()).toEqual({ status: "unavailable" })
    jest.advanceTimersByTime(15000)
    expect(grant.read()).toEqual(original)
    expect(grant.signal.aborted).toBe(false)
    expect(grant.remoteValid()).toBe(false)
    expect(retired).toBe(false)
    expect(attempts).toBe(1)
    expect((await grant.renew()).status).toBe("verified")
    expect(grant.remoteValid()).toBe(true)
    expect(attempts).toBe(2)
  } finally {
    grant.dispose()
  }
})

test.each(["withdraw", "dispose"])("coalesced checks cannot restore authority after %s", async (action) => {
  const delayed = Promise.withResolvers<typeof verified>()
  let current = true
  let attempts = 0
  const grant = superviseGrant(
    Date.now(),
    "instance",
    "scope",
    verified,
    () => current,
    () => {
      current = false
    },
    () => {
      attempts++
      return delayed.promise
    },
  )
  try {
    const pending = Promise.all([grant.renew(), grant.renew()])
    expect(attempts).toBe(1)
    if (action === "dispose") grant.dispose()
    if (action === "withdraw") current = false
    delayed.resolve(verified)
    expect(await pending).toEqual([{ status: "missing" }, { status: "missing" }])
    expect(grant.signal.aborted).toBe(true)
  } finally {
    grant.dispose()
  }
})

test("only a live tunnel renews online, and its outage cuts off external streams without locking local work", () => {
  jest.useFakeTimers()
  let attempts = 0
  let closed = false
  const grant = superviseGrant(
    Date.now(),
    "instance",
    "scope",
    verified,
    () => true,
    () => {},
    async () => (++attempts === 2 ? verified : { status: "unavailable" }),
  )
  const socket = new Socket()
  try {
    expect(grant.allowClient(socket)).toBe(true)
    grant.watchTunnel(() => {
      closed = true
    })
    jest.advanceTimersByTime(30000)
    expect(attempts).toBe(1)
    jest.advanceTimersByTime(2000)
    expect(attempts).toBe(2)
    jest.advanceTimersByTime(44999)
    expect(socket.destroyed).toBe(false)
    jest.advanceTimersByTime(1)
    expect(closed).toBe(true)
    expect(socket.destroyed).toBe(true)
    expect(grant.read().status).toBe("verified")
    expect(grant.allowClient(socket)).toBe(false)
    const stopped = attempts
    jest.advanceTimersByTime(30000)
    expect(attempts).toBe(stopped)
  } finally {
    grant.dispose()
    socket.destroy()
  }
})

const losses = [
  { reply: { status: "rejected" as const }, terminal: "rejected" as const },
  { reply: { status: "denied" as const }, terminal: "denied" as const },
  { reply: { ...verified, subject: "other" }, terminal: "mismatch" as const },
  { reply: { ...verified, hidden: ["7777"] }, terminal: "denied" as const },
]

test.each(losses)("confirmed $terminal withdraws the original generation once", async ({ reply, terminal }) => {
  let withdrawals = 0
  const grant = superviseGrant(
    Date.now(),
    "instance",
    "scope",
    verified,
    () => true,
    () => {
      withdrawals++
    },
    async () => reply,
  )
  try {
    await Promise.all([grant.renew(), grant.renew()])
    expect(grant.read()).toEqual({ status: terminal })
    expect(grant.signal.aborted).toBe(true)
    expect(withdrawals).toBe(1)
  } finally {
    grant.dispose()
  }
})

function localGrant(current = () => true) {
  return superviseGrant(
    Date.now(),
    "instance",
    "scope",
    verified,
    current,
    () => {},
    async () => verified,
  )
}

test("only live attachments hold a used owner, and a delayed close cannot remove its replacement", async () => {
  jest.useFakeTimers()
  const grant = localGrant()
  const idle = () => grant.idle(() => true)
  try {
    const first = await grant.renew()
    if (first.status !== "verified") throw new Error("Attach failed")
    expect(grant.present(first.attachment, "wrong")).toBeUndefined()
    expect(grant.present("unknown", first.generation)).toBeUndefined()
    const previous = grant.present(first.attachment, first.generation)!
    const replacement = grant.present(first.attachment, first.generation)!
    expect(grant.confirm(first.attachment, first.generation, previous.attempt)).toBe(false)
    expect(grant.confirm(first.attachment, first.generation, replacement.attempt)).toBe(true)
    previous.release()
    jest.advanceTimersByTime(31000)
    expect(idle()).toBe(false)
    replacement.release()
    jest.advanceTimersByTime(5000)
    expect(idle()).toBe(false)
    jest.advanceTimersByTime(1)
    expect(idle()).toBe(true)
    expect(grant.idle(() => false)).toBe(false)
    const next = await grant.renew()
    if (next.status !== "verified") throw new Error("Attach failed")
    jest.advanceTimersByTime(15000)
    expect(idle()).toBe(false)
    const connection = grant.present(next.attachment, next.generation)!
    expect(grant.confirm(next.attachment, next.generation, connection.attempt)).toBe(true)
    expect(grant.confirm(next.attachment, next.generation, connection.attempt)).toBe(true)
    connection.release()
    jest.advanceTimersByTime(5000)
    expect(idle()).toBe(false)
    jest.advanceTimersByTime(1)
    connection.release()
    expect(idle()).toBe(true)
  } finally {
    grant.dispose()
  }
})

test("an unconfirmed close preserves the original reservation across a long gap and a replacement", async () => {
  jest.useFakeTimers()
  const grant = localGrant()
  const idle = () => grant.idle(() => true)
  try {
    const full = await grant.renew()
    const lite = await grant.renew()
    if (full.status !== "verified" || lite.status !== "verified") throw new Error("Attach failed")
    const host = grant.present(full.attachment, full.generation)!
    const open = () => grant.present(lite.attachment, lite.generation)!
    const first = open()
    expect(grant.confirm(full.attachment, full.generation, host.attempt)).toBe(true)
    host.release()
    jest.advanceTimersByTime(4000)
    first.release()
    jest.advanceTimersByTime(6500)
    expect(idle()).toBe(false)

    const retry = open()
    expect(grant.confirm(lite.attachment, lite.generation, first.attempt)).toBe(false)
    expect(grant.confirm(lite.attachment, "wrong", retry.attempt)).toBe(false)
    expect(grant.confirm(full.attachment, full.generation, retry.attempt)).toBe(false)
    retry.release()
    expect(grant.confirm(lite.attachment, lite.generation, retry.attempt)).toBe(false)
    jest.advanceTimersByTime(24999 - 4000 - 6500)
    expect(idle()).toBe(false)
    jest.advanceTimersByTime(1)
    expect(idle()).toBe(true)
  } finally {
    grant.dispose()
  }
})

test.each(["withdraw", "dispose"])("an outstanding presence cannot confirm after %s", async (action) => {
  jest.useFakeTimers()
  let current = true
  const grant = localGrant(() => current)
  try {
    const host = await grant.renew()
    if (host.status !== "verified") throw new Error("Attach failed")
    const connection = grant.present(host.attachment, host.generation)!
    if (action === "withdraw") current = false
    if (action === "dispose") grant.dispose()
    expect(grant.confirm(host.attachment, host.generation, connection.attempt)).toBe(false)
    expect(grant.signal.aborted).toBe(true)
    expect(grant.present(host.attachment, host.generation)).toBeUndefined()
    connection.release()
  } finally {
    grant.dispose()
  }
})

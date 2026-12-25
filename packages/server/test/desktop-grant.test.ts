import { afterEach, expect, jest, test } from "bun:test"
import { superviseGrant } from "../src/desktop-grant"

afterEach(() => jest.useRealTimers())

const verified = { status: "verified" as const, subject: "employee", hidden: [] }

test("failed attach cannot borrow or extend a live grant, and expiry preserves enrollment", async () => {
  jest.useFakeTimers()
  const start = Date.now()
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
    async () => ({ status: "unavailable" }),
  )
  try {
    const original = grant.read()
    expect(await grant.renew()).toEqual({ status: "unavailable" })
    expect(grant.read()).toBe(original)
    jest.advanceTimersByTime(44999)
    expect(grant.read()).toMatchObject({ status: "verified", expires: start + 45000 })
    jest.advanceTimersByTime(1)
    expect(grant.read().status).toBe("expired")
    expect(retired).toBe(false)
    expect(grant.signal.aborted).toBe(true)
  } finally {
    grant.dispose()
  }
})

test("a temporary outage retries within the original deadline and cannot revive a withdrawn grant", async () => {
  jest.useFakeTimers()
  const start = Date.now()
  const delayed = Promise.withResolvers<typeof verified>()
  let current = true
  let attempts = 0
  const grant = superviseGrant(
    start,
    "instance",
    "scope",
    verified,
    () => current,
    () => {
      current = false
    },
    async () => {
      attempts++
      if (attempts === 1) return { status: "unavailable" }
      if (attempts === 2) return verified
      return delayed.promise
    },
  )
  try {
    jest.advanceTimersByTime(30000)
    expect(attempts).toBe(1)
    expect(grant.read()).toMatchObject({ expires: start + 45000 })
    jest.advanceTimersByTime(2000)
    expect(attempts).toBe(2)
    expect(grant.read()).toMatchObject({ expires: start + 77000 })
    const pending = grant.renew()
    current = false
    delayed.resolve(verified)
    await pending
    expect(grant.read().status).toBe("missing")
    expect(grant.signal.aborted).toBe(true)
  } finally {
    grant.dispose()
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

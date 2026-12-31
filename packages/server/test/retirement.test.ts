import { afterEach, expect, jest, test } from "bun:test"
import { Effect, Fiber, Latch } from "effect"
import { mkdtempSync, rmSync, unlinkSync, watch, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { manageRetirement, observeEnrollment, superviseGrant } from "../src/desktop-grant"

afterEach(() => jest.useRealTimers())

const verified = { status: "verified" as const, subject: "fixture", hidden: [] }

function fixture() {
  jest.useFakeTimers()
  const root = mkdtempSync(path.join(tmpdir(), "retire-"))
  const state = {
    job: false,
    delivery: false,
    session: false,
    lite: false,
    checks: 0,
    reads: 0,
    probes: 0,
    exits: 0,
    verify: async () => verified,
    wait: Effect.void,
  }
  const grant = superviseGrant(
    Date.now(),
    "owner",
    "scope",
    verified,
    () => ++state.reads > 0,
    () => {},
    () => state.verify(),
  )
  const watcher = watch(root)
  const owner = observeEnrollment(root, "login", grant, { open: () => watcher, now: () => Date.now() })
  const policy = manageRetirement(root, grant, () => {
    state.probes++
    return state.lite
  })
  grant.signal.addEventListener("abort", () => state.exits++)
  const run = policy.retireWhenIdle(
    Effect.suspend(() => {
      state.checks++
      return state.wait.pipe(Effect.as(state.job))
    }),
    () => state.delivery,
    Effect.sync(() => new Set(state.session ? ["active"] : [])),
  )
  const attach = async () => {
    const opening = await owner.renew()
    if (opening.status !== "verified") throw new Error("Verification failed")
    const present = () => owner.present(opening.attachment, opening.generation)!
    const confirm = (attempt: string) => owner.confirm(opening.attachment, opening.generation, attempt)
    return { present, confirm }
  }
  const depart = async () => {
    const open = await attach()
    const client = open.present()
    expect(open.confirm(client.attempt)).toBe(true)
    client.release()
    return open
  }
  const event = (name: string | Buffer | null | undefined) => watcher.emit("change", "rename", name)
  const mark = (name = "stop-idle") => writeFileSync(path.join(root, name), "")
  const tick = () => owner.onRegistrationCheck(5000)
  const fiber = Effect.runFork(run)
  return {
    owner,
    state,
    attach,
    depart,
    event,
    mark,
    tick,
    root,
    fiber,
    async [Symbol.asyncDispose]() {
      await Effect.runPromise(Fiber.interrupt(fiber))
      owner.dispose()
      rmSync(root, { recursive: true })
    },
  }
}

test("first launch ignores reservations and stops strictly after the original 30 seconds", async () => {
  await using f = fixture()
  jest.advanceTimersByTime(29000)
  await f.attach()
  jest.advanceTimersByTime(999)
  f.event(null)
  expect(f.state.checks).toBe(0)
  jest.advanceTimersByTime(1)
  expect(f.state.exits).toBe(0)
  jest.advanceTimersByTime(1)
  expect(f.state.exits).toBe(1)
  expect(f.state.probes).toBe(0)
  expect(jest.getTimerCount()).toBe(0)
})

test("a pending verification keeps the first owner until it finishes", async () => {
  await using f = fixture()
  const pending = Promise.withResolvers<typeof verified>()
  f.state.verify = () => pending.promise
  const request = f.owner.renew()
  jest.advanceTimersByTime(31000)
  f.tick()
  expect(f.state.checks).toBe(0)
  pending.resolve(verified)
  await request
  expect(f.state.exits).toBe(1)
})

test("a used owner requires a current marker strictly after five seconds, even on an enrollment check", async () => {
  await using f = fixture()
  f.mark()
  const open = await f.attach()
  const old = open.present()
  const client = open.present()
  expect(open.confirm(client.attempt)).toBe(true)
  old.release()
  for (let i = 0; i < 11; i++) {
    jest.advanceTimersByTime(5000)
    f.tick()
  }
  expect(f.state.probes).toBe(0)
  client.release()
  jest.advanceTimersByTime(4999)
  f.event("STOP-IDLE")
  expect(f.state.checks).toBe(0)
  jest.advanceTimersByTime(1)
  const reads = f.state.reads
  f.tick()
  expect(f.state.reads).toBe(reads + 1)
  expect(f.state.exits).toBe(0)
  jest.advanceTimersByTime(1)
  f.event("stop-idle")
  expect(f.state.exits).toBe(1)
  expect(f.state.checks).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
})

test("a warm retry cannot renew the 25 second reservation", async () => {
  await using f = fixture()
  await f.depart()
  f.mark()
  const opening = await f.attach()
  const first = opening.present()
  first.release()
  jest.advanceTimersByTime(7000)
  const retry = opening.present()
  expect(opening.confirm(first.attempt)).toBe(false)
  retry.release()
  jest.advanceTimersByTime(17999)
  expect(f.state.exits).toBe(0)
  jest.advanceTimersByTime(1)
  expect(f.state.exits).toBe(1)
})

test("a confirmed successor cancels retirement until its own last departure", async () => {
  await using f = fixture()
  f.mark("retire-owner")
  await f.depart()
  jest.advanceTimersByTime(4999)
  const next = await f.attach()
  jest.advanceTimersByTime(7000)
  const live = next.present()
  expect(next.confirm(live.attempt)).toBe(true)
  jest.advanceTimersByTime(25000)
  expect(f.state.checks).toBe(0)
  live.release()
  jest.advanceTimersByTime(5001)
  expect(f.state.exits).toBe(1)
})

test("a missed marker and each unobservable work completion reconcile only on successful checks", async () => {
  await using f = fixture()
  await f.depart()
  f.mark("retire-other")
  jest.advanceTimersByTime(5001)
  f.tick()
  expect(f.state.checks).toBe(0)
  f.mark("retire-owner")
  f.state.lite = true
  f.tick()
  expect(f.state.probes).toBe(1)
  f.state.lite = false
  f.state.job = true
  f.tick()
  expect(f.state.checks).toBe(1)
  f.state.job = false
  f.state.delivery = true
  f.tick()
  expect(f.state.exits).toBe(0)
  f.state.delivery = false
  f.state.session = true
  f.tick()
  expect(f.state.exits).toBe(0)
  f.state.session = false
  f.tick()
  expect(f.state.exits).toBe(1)
})

test.each(["STOP-IDLE", "RETIRE~1", "retire-OWNER", "", null, undefined, Buffer.from("stop-idle")])(
  "coalesces marker notifications during work checks (%s)",
  async (name) => {
    await using f = fixture()
    await f.depart()
    jest.advanceTimersByTime(5001)
    const gate = Latch.makeUnsafe()
    f.state.wait = gate.await
    f.mark("retire-owner")
    f.event("unrelated")
    expect(f.state.checks).toBe(0)
    f.event(name)
    f.event(name)
    f.mark()
    f.event("stop-idle")
    expect(f.state.checks).toBe(1)
    gate.openUnsafe()
    expect(f.state.checks).toBe(2)
    expect(f.state.exits).toBe(1)
  },
)

test("a marker removed during a work check cancels exit even if its removal event was lost", async () => {
  await using f = fixture()
  await f.depart()
  jest.advanceTimersByTime(5001)
  const gate = Latch.makeUnsafe()
  f.state.wait = gate.await
  f.mark("retire-owner")
  f.event("retire-owner")
  expect(f.state.checks).toBe(1)
  unlinkSync(path.join(f.root, "retire-owner"))
  gate.openUnsafe()
  expect(f.owner.read().status).toBe("verified")
  f.mark()
  f.event("stop-idle")
  expect(f.state.exits).toBe(1)
})

test("a new presence during a suspended work check invalidates the old departure", async () => {
  await using f = fixture()
  const open = await f.depart()
  f.mark()
  const gate = Latch.makeUnsafe()
  f.state.wait = gate.await
  jest.advanceTimersByTime(5001)
  expect(f.state.checks).toBe(1)
  const first = open.present()
  const successor = open.present()
  first.release()
  gate.openUnsafe()
  jest.advanceTimersByTime(6000)
  f.tick()
  expect(f.state.exits).toBe(0)
  successor.release()
  jest.advanceTimersByTime(5000)
  expect(f.state.exits).toBe(0)
  jest.advanceTimersByTime(1)
  expect(f.state.exits).toBe(1)
})

test("shared verification hands off to warm reservations without a retirement gap", async () => {
  await using f = fixture()
  await f.depart()
  f.mark()
  const pending = Promise.withResolvers<typeof verified>()
  f.state.verify = () => pending.promise
  const requests = Promise.all([f.attach(), f.attach()])
  jest.advanceTimersByTime(6501)
  pending.resolve(verified)
  const openings = await requests
  const client = openings[0].present()
  expect(openings[0].confirm(client.attempt)).toBe(true)
  client.release()
  jest.advanceTimersByTime(24999)
  expect(f.state.checks).toBe(0)
  jest.advanceTimersByTime(1)
  expect(f.state.exits).toBe(1)
})

test("scope interruption and disposal cancel waiting deadlines and invalidate stale callbacks", async () => {
  await using f = fixture()
  expect(jest.getTimerCount()).toBe(1)
  await Effect.runPromise(Fiber.interrupt(f.fiber))
  expect(jest.getTimerCount()).toBe(0)
  f.owner.dispose()
  f.event(null)
  f.tick()
  jest.advanceTimersByTime(90000)
  expect(f.state.checks).toBe(0)
  expect(f.state.exits).toBe(1)
})

test("a named sibling triggers an enrollment read without resetting the registration deadline", async () => {
  await using f = fixture()
  const opening = await f.attach()
  opening.present()
  const reads = f.state.reads
  for (let i = 0; i < 11; i++) {
    jest.advanceTimersByTime(5000)
    f.tick()
  }
  jest.advanceTimersByTime(4999)
  f.event("pending-other")
  f.event("cleanup-other")
  expect(f.state.reads).toBe(reads)
  f.event("ENROLLED-OTHER")
  expect(f.state.reads).toBe(reads + 1)
  jest.advanceTimersByTime(1)
  f.tick()
  expect(f.state.reads).toBe(reads + 2)
})

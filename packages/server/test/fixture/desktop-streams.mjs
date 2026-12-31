import { privateRelay, ready, registration, snapshot } from "@opencode/thape/desktop-client"
import { enrollment, logoutEnrollment } from "@opencode/thape/managed"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, renameSync, rmSync, watch, writeFileSync } from "node:fs"
import { observeEnrollment, superviseGrant } from "../../src/desktop-grant"
import { liteGrant } from "../../src/lite"
import { ServerProcess } from "../../src/process"
import { desktopServer } from "./desktop-server"

const root = process.cwd()
assert.equal(root, process.env.HOME)
const file = root + "/state/opencode/service-eric_dev.json"
const adapter = root + "/identity"
const verified = { status: "verified", subject: "fixture", hidden: [] }
mkdirSync("state/opencode", { recursive: true })
mkdirSync("silent")

const run = Effect.fnUntraced(function* (change) {
  const marker = "enrolled-" + randomUUID()
  const other = "enrolled-" + randomUUID()
  writeFileSync(marker, "")
  const owner = enrollment(root)
  const grant = superviseGrant(
    Date.now(),
    randomUUID(),
    owner.scope,
    verified,
    owner.current,
    () => assert.fail(),
    async () => verified,
  )
  yield* Effect.addFinalizer(() => Effect.sync(grant.dispose))
  let aborted
  grant.signal.addEventListener("abort", () => {
    aborted = process.hrtime.bigint()
  })
  let now = 0
  const observed = observeEnrollment(
    root,
    owner.id,
    grant,
    change === "missed" ? { open: () => watch("silent"), now: () => now, wall: () => 0 } : undefined,
  )
  const lite = liteGrant(grant, adapter, file, owner.lease)
  const password = randomUUID()
  const server = yield* ServerProcess.start(desktopServer(root, password), {
    grant: { ...observed, scope: owner.scope, lite, idle: () => false },
    onListen: (address) =>
      Effect.sync(() => {
        const url = "http://127.0.0.1:" + address.port
        writeFileSync(file, JSON.stringify({ id: grant.instance, pid: process.pid, version: "unknown", url }), {
          mode: 0o600,
        })
        return Effect.sync(() => rmSync(file))
      }),
  })
  const original = snapshot(file)
  const connect = () =>
    ready(
      registration(original),
      server.address.port,
      process.execPath,
      adapter,
      owner,
      () => owner.current() && snapshot(file) === original,
      password,
    )
  const full = yield* Effect.promise(connect)
  yield* Effect.addFinalizer(() => Effect.sync(full.close))
  yield* Effect.promise(() => full.start(root, () => {}))
  const renderer = "Bearer " + randomUUID()
  const relay = privateRelay(full, () => process.pid, { renderer })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      relay.close()
      relay.closeAllConnections()
    }),
  )
  relay.listen(0, "127.0.0.1")
  yield* Effect.promise(() => once(relay, "listening"))
  const launcher = yield* Effect.promise(connect)
  yield* Effect.addFinalizer(() => Effect.sync(launcher.close))
  const child = fork(process.argv[2])
  const exit = once(child, "exit")
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill()
      await exit
    }),
  )
  const handoff = yield* Effect.promise(() =>
    launcher.bind(root, child.pid, process.pid, process.execPath, performance.now() + 10000),
  )
  const message = () =>
    Promise.race([once(child, "message").then(([value]) => value), exit.then(() => assert.fail("early reader exit"))])
  const opened = message()
  child.send({
    binding: handoff.binding,
    permission: handoff.permission,
    renderer,
    relay: "http://127.0.0.1:" + relay.address().port,
  })
  assert.equal(yield* Effect.promise(() => opened), "connected")
  const delivered = message()
  yield* server.updateAvailable("2.0.0")
  assert.equal(yield* Effect.promise(() => delivered), "delivered")
  // Compare the child’s monotonic timestamps with the trigger, not when IPC delivered them.
  const ended = message()
  assert(full.current() && lite.occupied() && !aborted)
  const trigger = process.hrtime.bigint()
  if (change === "logout") logoutEnrollment(root, "/usr/bin/true")
  if (change === "replace") {
    writeFileSync("replacement", "")
    renameSync("replacement", marker)
  }
  if (change === "duplicate" || change === "missed") writeFileSync(other, "")
  if (change === "missed") {
    now = 59999
    observed.onRegistrationCheck(5000)
    assert(!aborted)
    now++
    observed.onRegistrationCheck(5000)
  }
  const times = yield* Effect.promise(() => ended)
  yield* server.shutdown
  // Full can also detect withdrawal through its own binding watcher.
  assert(aborted && BigInt(times[0]) >= aborted && BigInt(times[1]) >= trigger)
  assert.deepEqual(yield* Effect.promise(() => exit), [0, null])
  assert(!lite.occupied())
  rmSync(marker, { force: true })
  rmSync(other, { force: true })
})

for (const change of ["logout", "replace", "duplicate", "missed"]) {
  await Effect.runPromise(Effect.scoped(run(change)))
}

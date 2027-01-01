// desktop_service.rs supplies a disposable home, an empty working directory and a matching TS CLI.
// Import only Electron's platform-independent helpers. No Electron runtime or staged installer is involved.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"
import { Effect } from "effect"
import { OpenCode } from "../../../../client/src/promise/index.ts"
import { fallback, Service } from "../../../../client/src/promise/service.ts"
import { BackgroundServiceMachine } from "../../../../desktop-electron/src/main/service/background-service-machine.ts"
import { parseCliVersion, serviceFile } from "../../../../desktop-electron/src/main/service/cli-version.ts"
import { ServiceOptions } from "../../../../desktop-electron/src/main/service/service-options.ts"
import { SidecarCredentials } from "../../../../desktop-electron/src/main/service/sidecar-credentials.ts"
import { NodeFileSystem } from "../../../../util/src/effect/node-platform.ts"

const [native, expected] = process.argv.slice(2)
const channel = process.env.OPENCODE_CHANNEL!
const stateHome = process.env.XDG_STATE_HOME!
const source = process.env.TS_CLI!
assert(native && expected && source && stateHome && channel, "run through cargo test --test desktop_service")

// The parent must keep reaping its children while a service command waits for the previous owner to exit.
async function run(...args: string[]) {
  const result = await promisify(execFile)(native, args, { timeout: 30_000, windowsHide: true })
  return result.stdout.trim()
}

const version = parseCliVersion(await run("--version"))
assert.equal(version, expected)
// Avoid repeatedly replacing a backend from an unrelated release when a packaged comparison is misconfigured.
if (version !== "local") {
  const backend = await promisify(execFile)(process.env.OPENCODE_TS_BIN!, ["--version"], { timeout: 30_000 })
  assert.equal(parseCliVersion(backend.stdout.trim()), version, "OPENCODE_TS_BIN must match the native package")
}
// Compare the runtime channel against the channel embedded in the actual backend.
const paths = ["debug", "paths", "db"]
const database = await promisify(execFile)(
  version === "local" ? process.execPath : process.env.OPENCODE_TS_BIN!,
  version === "local" ? ["--no-env-file", source, ...paths] : paths,
  { timeout: 30_000, windowsHide: true },
)
assert.equal(await run(...paths), database.stdout.trim())
const file = serviceFile({ version, server: channel, stateHome }) ?? fallback()
const config = ServiceOptions.configDirectory()
const settings = Bun.file(path.join(config, path.basename(file)))
const origins = ["https://renderer.example", "https://extensions.example"]
const starts: string[] = []
const modes: string[] = []

// ServiceOptions uses a fixed port for election. Reserve a free loopback port for this sandbox.
const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
const port = listener.port
listener.stop()
await run("service", "set", "port", String(port))
await run("service", "set", "env", "XDG_STATE_HOME", path.join(stateHome, "ignored"))
const content = JSON.stringify({ username: "saved-user" })
await run("service", "set", "env", "OPENCODE_CONFIG_CONTENT", content)
await Bun.write(path.join(config, "opencode.json"), JSON.stringify({ default_agent: "custom-agent" }))
const password = await run("service", "get", "password")
assert(password.length > 0)

async function ensure(required?: string, command = [native]) {
  const env = await Effect.runPromise(ServiceOptions.env(file).pipe(Effect.provide(NodeFileSystem.layer)))
  assert.deepEqual(env, { OPENCODE_CONFIG_CONTENT: content })
  const service = await Service.ensure(
    ServiceOptions.ensure({
      cli: { command },
      file,
      version: required,
      isolated: false,
      env,
      onStart: (reason, previous) => starts.push(previous ? `${reason}:${previous}` : reason),
    }),
  )
  assert(service.auth?.type === "basic" && service.auth.password === password)
  assert.equal(service.url, `http://127.0.0.1:${port}`)
  return { url: service.url, password: service.auth.password }
}

function client(data: SidecarCredentials.Data) {
  const authorization = SidecarCredentials.authorization(data, data.url)
  assert(authorization)
  return OpenCode.make({ baseUrl: data.url, headers: { authorization } })
}

async function verify(data: SidecarCredentials.Data, cors: boolean) {
  const info = await Bun.file(file).json()
  assert(info.id && info.password === password)
  assert.equal(info.url, data.url)
  assert.equal(info.version, version)
  const url = new URL("/api/info", data.url).href
  const authorization = SidecarCredentials.authorization(data, url)
  assert(authorization)
  assert.equal(SidecarCredentials.authorization(data, origins[0]), undefined)
  const signal = AbortSignal.timeout(30_000)
  assert.equal((await fetch(url, { signal })).status, 401)
  for (const origin of origins) {
    const response: Response = await fetch(url, { headers: { authorization, origin }, signal })
    assert.equal(response.headers.get("access-control-allow-origin"), cors ? origin : null)
  }
  const api = client(data)
  const health = await api.server.info({ signal })
  assert.equal(health.pid, info.pid)
  assert.equal(health.version, version)
  // The native status probe allows only two seconds. Let the HTTP checks absorb cold startup on busy runners.
  assert.equal(await run("service", "status"), data.url)
  const entries = await api.config.get({ location: { directory: process.cwd() } }, { signal })
  assert(entries.some((entry) => entry.type === "document" && entry.info.default_agent === "custom-agent"))
  assert(entries.some((entry) => entry.type === "document" && entry.info.username === "saved-user"))
  for await (const event of api.event.subscribe({ signal: AbortSignal.timeout(10_000) })) {
    assert.equal(event.type, "server.connected")
    assert(event.data.stream)
    return { stream: event.data.stream, id: info.id }
  }
  assert.fail("SSE ended before server.connected")
}

const exercise = Effect.gen(function* () {
  const machine = yield* BackgroundServiceMachine.make({
    probe: Effect.succeed(undefined),
    ensure: (mode) =>
      Effect.tryPromise(async () => {
        modes.push(mode)
        if (mode === "initial") await run("service", "set", "cors", origins.join(","))
        return ensure(mode === "initial" ? version : undefined)
      }),
    publish: SidecarCredentials.set,
  })
  const initial = yield* machine.connection
  assert.deepEqual(SidecarCredentials.ready(initial), { url: initial.url })
  assert.deepEqual((yield* Effect.promise(() => settings.json())).cors, origins)
  const first = yield* Effect.promise(() => verify(initial, true))
  assert.equal(yield* Effect.promise(() => run("service", "start")), initial.url)
  const ready = yield* machine.reconnect
  const second = yield* Effect.promise(() => verify(ready, true))
  assert.notEqual(first.stream, second.stream)
  assert.equal(first.id, second.id)
  assert.deepEqual(modes, ["initial", "reconnect"])
  assert.deepEqual(starts, ["missing"])

  // A fresh launch with no origins stops the owner. An update handoff can leave a different version running.
  yield* Effect.promise(() => run("service", "unset", "cors"))
  assert.equal(yield* Effect.promise(() => run("service", "status")), "stopped")
  assert.equal((yield* Effect.promise(() => settings.json())).cors, undefined)
  const previous = "0.0.0-previous-1"
  yield* Effect.promise(() =>
    ensure(previous, [
      process.execPath,
      "--no-env-file",
      `--define=OPENCODE_VERSION:${JSON.stringify(previous)}`,
      `--define=OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
      source,
    ]),
  )
  // A reconnect adopts the running version. Only an initial version check hands off to a replacement.
  const connected = yield* machine.reconnect
  assert.deepEqual(starts, ["missing", "missing"])
  // C42. Seed before handoff so the new server's custom global config location is cold at logout.
  const revocations: string[] = []
  const issuer = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          if (new URL(request.url).pathname !== "/auth/oauth/revoke") return new Response(null, { status: 404 })
          const form = new URLSearchParams(await request.text())
          revocations.push(`${request.method} ${form.get("token_type_hint")} ${form.get("token")}`)
          return new Response(null, { status: 204 })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const account = yield* Effect.promise(() =>
    client(connected).credential.create({
      integrationID: "opencode",
      label: "fixture",
      value: {
        type: "oauth",
        methodID: "device",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: 0,
        metadata: { server: issuer.url.origin },
      },
    }),
  )
  const upgraded = yield* Effect.promise(() => ensure(version))
  assert.deepEqual(starts, ["missing", "missing", `version-mismatch:${previous}`])
  yield* Effect.promise(() => run("auth", "logout", "opencode", account.id))
  assert.deepEqual(revocations, ["POST refresh_token fixture-refresh"])
  assert.deepEqual(yield* Effect.promise(() => client(upgraded).credential.list()), [])
  yield* Effect.promise(() => verify(upgraded, false))
  yield* machine.dispose
})

try {
  await Effect.runPromise(Effect.scoped(exercise))
} finally {
  await Service.stop({ file, pty: "clear" })
}
assert.equal(await run("service", "status"), "stopped")
assert.equal(await Service.discover({ file }), undefined)
// Windows terminates the owner by handle, so it can leave an inert registration for the next launch to replace.
if (process.platform !== "win32") assert.equal(await Bun.file(file).exists(), false)

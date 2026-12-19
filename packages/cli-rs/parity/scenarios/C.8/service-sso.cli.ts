import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { OpenCode } from "../../../../client/src/promise/index"
import { command } from "../../cli/client"
import { defineCli } from "../../cli/run"

const timeout = 90_000
const entry = path.join(import.meta.dir, "identity.ts")

export default defineCli({
  args: [],
  command: (side) => ["bun", "--no-env-file", "--no-install", import.meta.path, ...command(side, [], entry)],
  env: {
    // Reuse transpiled CLI source across the isolated homes of both sides.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(tmpdir(), "opencode-rs-sso-bun-cache"),
    OPENCODE_TS_BIN: entry,
    OPENCODE_CHANNEL: "local",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_FFF: "1",
    OPENCODE_FILEWATCHER_DISABLE: "1",
  },
  timeout,
  collect: ["home/.local/state/opencode/service-local.json"],
  validate(record) {
    if (record.exit !== 0 || record.stdout !== "service identity verified\n")
      return "SSO or service configuration failed"
    if (record.files?.["home/.local/state/opencode/service-local.json"] !== null) return "stale registration"
  },
})

if (import.meta.main) {
  const deadline = performance.now() + timeout
  // Share the scenario budget across cold starts and debug commands, leaving time for service stop.
  const workDeadline = deadline - 15_000
  const config = path.join(process.env.HOME!, "bundled config")
  const password = crypto.randomUUID()
  await mkdir(config)
  const run = async (...args: string[]) => {
    const name = args.slice(0, 2).join(" ")
    const start = performance.now()
    const remaining = Math.floor((name === "service stop" ? deadline : workDeadline) - start)
    assert(remaining > 0, `scenario deadline reached before ${name}`)
    const child = Bun.spawn([...Bun.argv.slice(2), ...args], {
      env: { ...process.env, OPENCODE_CONFIG_DIR: config, OPENCODE_PASSWORD: password },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: remaining,
    })
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    for (const secret of [password, "fixture-member", "fixture-provider-key", "fixture-expired"])
      assert(!out.includes(secret) && !err.includes(secret), "credential printed by CLI")
    assert.equal(exit, 0, `${name} exited with ${exit} after ${Math.round(performance.now() - start)}ms\n${err}`)
    return out.trim()
  }
  await Bun.write(
    path.join(config, "opencode.json"),
    JSON.stringify({
      providers: { fixture: { settings: { apiKey: "{env:OPENCODE_API_KEY}" } } },
    }),
  )
  await Bun.write(
    path.join(config, "agents", "fixture-agent.md"),
    "---\ndescription: Fixture agent\n---\nAnswer briefly.",
  )
  await Bun.write(
    path.join(config, "skills", "fixture-skill", "SKILL.md"),
    "---\nname: fixture-skill\ndescription: Fixture skill\n---\nBe brief.",
  )
  const expected: string[] = []
  for (const member of [true, false]) {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    const port = listener.port
    listener.stop()
    const settings = {
      port,
      password,
      hostname: "127.0.0.1",
      env: { THAPE_SSO_BEARER_API_KEY: member ? "fixture-member" : "fixture-expired" },
    }
    await writeFile(path.join(config, "service-local.json"), JSON.stringify(settings), { mode: 0o600 })
    try {
      const url = await run("service", "start")
      assert.equal(new URL(url).port, String(port))
      const headers = { authorization: `Basic ${btoa("opencode:" + password)}` }
      const client = OpenCode.make({ baseUrl: url, headers })
      const owner = await client.server.info()
      expected.push(`${owner.pid} serve POST opencode ${member}`)
      assert.equal(await run("service", "start"), url)
      const identity = await client.config.global()
      if (member) {
        assert.equal(identity.username, "Fixture Member")
        assert.equal(identity.clerk_code, "F17")
        assert.deepEqual(identity.hide_agents, ["fixture-private"])
        // A cold location can return partial catalogs while its plugins are loading.
        const location = { directory: process.cwd() }
        const catalogDeadline = Math.min(workDeadline, performance.now() + 15_000)
        while (true) {
          const agents = await client.agent.list({ location })
          const skills = await client.skill.list({ location })
          const agent = agents.data.some((item) => item.id === "fixture-agent")
          const skill = skills.data.some((item) => item.id === "fixture-skill")
          if (agent && skill) break
          assert(performance.now() < catalogDeadline, agent ? "missing bundled skill" : "missing bundled agent")
          await Bun.sleep(100)
        }
        const agents = await run("debug", "agents")
        assert(agents.includes('"id": "fixture-agent"'), "missing bundled agent")
        const entries = await client.config.get({ location })
        assert(
          entries.some(
            (entry) =>
              entry.type === "document" && entry.info.providers?.fixture?.settings?.apiKey === "fixture-provider-key",
          ),
          "SSO provider key missing",
        )
        const managed = await run("debug", "config")
        assert.equal(await run("debug", "config", "--server", url), managed)
        assert(managed.includes("bundled config"))
        assert(managed.includes('"apiKey": "***"'))
      } else {
        assert.notEqual(identity.username, "Fixture Member")
        assert.equal(identity.clerk_code, undefined)
        assert.deepEqual(identity.hide_agents, [])
      }
      assert.equal((await client.server.info()).pid, owner.pid)
      assert.equal((await client.config.global()).username, identity.username)
    } finally {
      await run("service", "stop")
    }
  }
  // Slow startup can launch competing servers. Each authenticates before election.
  const requests = (await Bun.file(path.join(process.env.HOME!, "requests")).text()).trimEnd().split("\n")
  const pids = new Set<string>()
  for (const request of requests) {
    assert.match(request, /^\d+ serve POST opencode (true|false)$/)
    const pid = request.split(" ")[0]
    assert(!pids.has(pid), "duplicate SSO request from the same process")
    pids.add(pid)
  }
  for (const request of expected) assert(requests.includes(request), "wrong SSO request from elected server")
  console.log("service identity verified")
}

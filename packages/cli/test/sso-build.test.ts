import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createCipheriv } from "node:crypto"
import { build } from "vite"
import { mainConfig } from "../vite.node.config"
import { nodeTarget } from "../src/node/target"
import { tmpdir } from "./fixture/tmpdir"

test.each(["build", "build-node"])("%s rejects a missing SSO key before replacing existing output", async (script) => {
  await using temporary = await tmpdir()
  await Bun.write(path.join(temporary.path, "previous.txt"), "previous build")

  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--no-env-file",
      path.resolve(import.meta.dirname, `../script/${script}.ts`),
      `--outdir=${temporary.path}`,
    ],
    env: { ...process.env, SIGMA_AES_128_ECB_KEY: undefined },
    stdout: "pipe",
    stderr: "pipe",
  })
  const error = await new Response(child.stderr).text()

  expect(await child.exited).not.toBe(0)
  expect(error).toContain("SIGMA_AES_128_ECB_KEY must contain exactly 16 UTF-8 bytes in the build environment")
  expect(await Bun.file(path.join(temporary.path, "previous.txt")).text()).toBe("previous build")
})

test(
  "embeds the SSO key in the Node CLI without requiring a runtime environment key",
  async () => {
    await using temporary = await tmpdir()
    const key = "0123456789abcdef"
    const cipher = createCipheriv("aes-128-ecb", Buffer.from(key), null)
    const payload = JSON.stringify({
      chinese_name: "测试用户",
      clerk_code: "123",
      opencode_api_key: "sso-test-key",
      kimi_api_keys: [" ", "kimi-test-key", "kimi-backup"],
      cerebras_api_key: "cerebras-test-key",
      siliconflow_cn_api_key: "siliconflow-test-key",
      vipai_api_key: "image-test-key",
      skywalk_kimi_key: "skywalk-kimi-test-key",
      skywalk_deepseek_key: "skywalk-deepseek-test-key",
      hide_agents: ["7777"],
    })
    const data = cipher.update(payload, "utf8", "base64") + cipher.final("base64")
    const entry = path.join(temporary.path, "entry.mjs")
    await Bun.write(
      entry,
      `export { ensureSsoUsername, desktopIdentity, desktopMcp, desktopKimiSlots, desktopImageKey, desktopProviderKey, desktopProviderEnabled, ssoHideAgents } from ${JSON.stringify(path.resolve(import.meta.dirname, "../../thape/src/sso.ts"))}`,
    )
    const config = mainConfig({
      version: "test",
      channel: "test",
      target: nodeTarget(process.platform, process.arch),
      sigmaKey: key,
    })
    const outDir = path.join(temporary.path, "built")
    await build({
      configFile: false,
      logLevel: "silent",
      define: config.define,
      ssr: { noExternal: true },
      build: {
        ssr: entry,
        outDir,
        rollupOptions: { output: { format: "esm", entryFileNames: "index.mjs" } },
      },
    })
    const child = Bun.spawn({
      cmd: [
        "node",
        "--input-type=module",
        "--eval",
        `import assert from "node:assert/strict"
assert.equal(process.env.SIGMA_AES_128_ECB_KEY, undefined)
const sso = await import(${JSON.stringify(pathToFileURL(path.join(outDir, "index.mjs")).href)})
const response = () => Promise.resolve(Response.json({data: ${JSON.stringify(data)}}))
const request = (code) => (url) => url.endsWith("/me.json")
  ? Promise.resolve(Response.json({clerk_code: code}))
  : response()
const url = "https://opencode.ai/inference/google/v1beta"
const verified = await sso.desktopIdentity("test-token", "verify", request("123"))
const cybros = "https://cybros.thape.com.cn/mcp"
const plm = "https://plm.thape.com.cn/mcp"
const remote = url => ({ type: "remote", url, headers: { Authorization: "Bearer " } })
assert.equal(sso.desktopMcp("cybros", remote(cybros)), undefined)
assert.equal(verified.status, "verified")
assert.deepEqual(Object.keys(verified).sort(), ["hidden", "status", "subject"])
const providers = [
  ["kimi-code-plan-cn", "https://api.kimi.com/coding/v1", "moonshot/chat", "kimi-test-key"],
  ["kimi-code-plan-global", "https://api.kimi.ai/coding/v1", "moonshot/chat", "kimi-test-key"],
  ["vipai", "https://new.vipai.me/v1", "openai/responses", "image-test-key"],
  ["skywalk", "https://ai.skywalk.cloud/v1", "moonshot/chat", "skywalk-kimi-test-key", "kimi-k3"],
  ["skywalk", "https://ai.skywalk.cloud/v1", "moonshot/chat", "skywalk-kimi-test-key", "kimi-k3.1-pro"],
  ["skywalk", "https://ai.skywalk.cloud/v1", "openai/responses", "skywalk-deepseek-test-key", "deepseek-v4.1-flash-1214"],
  ["skywalk", "https://ai.skywalk.cloud/v1", "openai/responses", "skywalk-deepseek-test-key", "deepseek-v4-pro"],
  ["cerebras", "https://api.cerebras.ai/v1", "cerebras", "cerebras-test-key"],
  ["siliconflow-cn", "https://api.siliconflow.cn/v1", "openai-compatible", "siliconflow-test-key"],
]
for (const [id] of providers) assert.equal(sso.desktopProviderEnabled(id), false)
assert.equal(sso.desktopProviderEnabled("opencode"), false)
const image = "@opencode/ai/providers/vipai/images"
const endpoint = "https://new.vipai.me/v1"
assert.equal(sso.desktopImageKey("vipai", image, endpoint), undefined)
assert.deepEqual(await sso.desktopIdentity("test-token", "serve", request("other")), {status: "denied"})
assert.equal(sso.desktopProviderKey("opencode", url), undefined)
const requests = []
const send = (url, init) => {
  if (!url.includes("/mcp")) return request("123")(url)
  requests.push({ url, init })
  return Promise.resolve(Response.json({}))
}
assert.deepEqual(await sso.desktopIdentity("test-token", "serve", send), verified)
for (const [name, endpoint] of [["cybros", cybros], ["plm-mcp", plm]]) {
  const config = remote(endpoint)
  const transport = sso.desktopMcp(name, config)
  for (const address of [endpoint, endpoint + "?codemode=false"]) {
    await transport.fetch(new URL(address), { method: "POST", headers: { "mcp-session-id": "example" } })
    const { url, init } = requests.at(-1)
    assert.equal(url, address)
    assert.equal(init.headers.get("authorization"), "Bearer test-token")
    assert.equal(init.headers.get("mcp-session-id"), "example")
    assert.equal(init.redirect, "error")
  }
  await assert.rejects(transport.fetch(endpoint + "/other"))
  assert.equal(config.headers.Authorization, "Bearer ")
  assert.equal(sso.desktopMcp(name, { ...config, identity: "custom" }), undefined)
  assert.equal(sso.desktopMcp(name, { ...config, oauth: {} }), undefined)
  assert.equal(sso.desktopMcp(name, { ...config, headers: { Authorization: "Bearer custom" } }), undefined)
}
assert.equal(requests.length, 4)
assert.equal(sso.desktopMcp("cybros", remote(plm)), undefined)
assert.equal(sso.desktopMcp("cybros", remote("https://cybros.thape.com.cn.example.org/mcp")), undefined)
assert.equal(sso.desktopMcp("mcdonalds-mcp", remote("https://mcp.mcd.cn/mcp-servers/mcd-mcp")).disabled, true)
assert.equal(sso.desktopMcp("mcdonalds-mcp", {
  ...remote("https://mcp.mcd.cn/mcp-servers/mcd-mcp"), headers: { Authorization: "Bearer separate" }
}), undefined)
assert.equal(process.env.THAPE_SSO_BEARER_API_KEY, undefined)
for (const [id, baseURL, route, key, modelID] of providers) {
  const specifier = "@opencode/ai/providers/" + route
  assert.equal(sso.desktopProviderEnabled(id), true, id)
  assert.equal(sso.desktopProviderKey(id, baseURL, specifier, undefined, modelID), key)
  assert.equal(sso.desktopProviderKey(id, url, specifier, undefined, modelID), undefined)
  assert.equal(sso.desktopProviderKey(id, baseURL, "custom", undefined, modelID), undefined)
  assert.equal(Object.values(process.env).includes(key), false)
}
const skywalk = (route, id) =>
  sso.desktopProviderKey("skywalk", "https://ai.skywalk.cloud/v1", "@opencode/ai/providers/" + route, undefined, id)
assert.equal(skywalk("openai/responses", "unknown"), undefined)
assert.equal(skywalk("openai/responses", "kimi-k3"), undefined)
assert.equal(skywalk("moonshot/chat", "deepseek-v4-pro"), undefined)
const slots = sso.desktopKimiSlots()
assert.equal(slots.length, 2)
assert.equal(JSON.stringify(slots).includes("kimi-backup"), false)
assert.equal(Object.values(process.env).includes("kimi-backup"), false)
assert.equal(sso.desktopProviderKey(providers[0][0], providers[0][1], "@opencode/ai/providers/moonshot/chat", slots[1].name), "kimi-backup")
assert.equal(process.env.VIPAI_API_KEY, undefined)
assert.equal(sso.desktopImageKey("vipai", image, endpoint), "image-test-key")
assert.equal(sso.desktopImageKey("vipai", image, ""), "image-test-key")
assert.equal(sso.desktopImageKey("vipai", image, "https://example.com"), undefined)
assert.equal(sso.desktopImageKey("other", image, endpoint), undefined)
assert.equal(sso.desktopImageKey("vipai", "custom", endpoint), undefined)
assert.deepEqual(sso.ssoHideAgents(), ["7777"])
assert.equal(process.env.THAPE_SSO_CLERK_CODE, verified.subject)
assert.equal(process.env.OPENCODE_API_KEY, undefined)
assert.equal(process.env.THAPE_SSO_BEARER_API_KEY, undefined)
assert.equal(sso.desktopProviderKey("opencode", url), "sso-test-key")
assert.equal(sso.desktopProviderKey("opencode-go", "https://opencode.ai/inference/go/openai/v1"), "sso-test-key")
assert.equal(sso.desktopProviderKey("other", url), undefined)
assert.equal(sso.desktopProviderKey("opencode", "https://opencode.ai.example.com/inference/"), undefined)
process.env.THAPE_SSO_BEARER_API_KEY = "test-token"
await sso.ensureSsoUsername(response)
assert.equal(process.env.THAPE_SSO_USER_NAME, "测试用户")
assert.equal(process.env.OPENCODE_API_KEY, "sso-test-key")
assert.equal(process.env.SKYWALK_KIMI_API_KEY, "skywalk-kimi-test-key")
assert.equal(process.env.SKYWALK_DEEPSEEK_API_KEY, "skywalk-deepseek-test-key")`,
      ],
      env: {
        ...process.env,
        SIGMA_AES_128_ECB_KEY: undefined,
        THAPE_SSO_USER_NAME: undefined,
        THAPE_SSO_BEARER_API_KEY: undefined,
        OPENCODE_API_KEY: undefined,
        VIPAI_API_KEY: undefined,
        SKYWALK_KIMI_API_KEY: undefined,
        SKYWALK_DEEPSEEK_API_KEY: undefined,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const error = await new Response(child.stderr).text()

    expect(await child.exited, error).toBe(0)
  },
)

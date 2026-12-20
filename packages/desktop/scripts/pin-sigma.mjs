#!/usr/bin/env node
// Run from packages/desktop after staging a trusted, signed arm64 dev pair in
// target/debug/Resources (or pass the Resources directory as the first argument).
// Verify the embedded SSO configuration before replacing the exact binary pins.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const token = process.env.THAPE_SSO_BEARER_API_KEY
if (!token || !/^[!-~]{1,8192}$/.test(token)) throw new Error("Set THAPE_SSO_BEARER_API_KEY for employee sign-in")
const root = realpathSync(process.argv[2] ?? "target/debug/Resources")
const cli = join(root, "opencode-cli")
const native = join(root, "opencode-native")
const env = { NODE_USE_SYSTEM_CA: "1", NODE_USE_ENV_PROXY: "1", OPENCODE_TS_BIN: cli }
for (const key of ["HOME", "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
  if (process.env[key]) env[key] = process.env[key]
}

function version(binary) {
  const result = spawnSync(binary, ["--version"], { env, timeout: 20000, encoding: "utf8" })
  const match = result.stdout?.trim().match(/\bv?(0\.0\.0-dev-\d+)$/)
  if (result.status !== 0 || !match) throw new Error("Expected a development build of " + binary)
  return match[1]
}

const release = version(cli)
if (version(native) !== release) throw new Error("Node and Rust service versions differ")

// Node's child process pipes can be sockets. Give fd 3 a real FIFO, as Rune does.
const gate = `/bin/cat | /bin/sh -c 'export SIGMA_RUNE_CHANNEL=3:$$; exec 3<&0 </dev/null; exec "$1" --sigma-rune-verify' sigma "$1"`
const check = spawnSync("/bin/sh", ["-c", gate, "sigma", cli], {
  env: { ...env, SIGMA_RUNE_AUTH: "verify" },
  input: "sigma-rune/1 verify\n" + token + "\n",
  encoding: "utf8",
  timeout: 15000,
})
const reply = check.status === 0 && (await new Response(check.stdout).json().catch(() => undefined))
if (reply?.status !== "verified") {
  throw new Error("Employee sign-in failed. Check the build's SSO key and network before pinning.")
}

async function digest(binary) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(binary)) hash.update(chunk)
  return hash.digest("hex")
}

const file = "apps/desktop/src/workspace/servers/sidecar/sigma/stage.rs"
let source = readFileSync(file, "utf8")
for (const [name, value] of Object.entries({ NODE: await digest(cli), RUST: await digest(native), VERSION: release })) {
  const field = new RegExp('const ' + name + ': &str = "[^"]+";')
  if (!field.test(source)) throw new Error("Missing pin " + name)
  source = source.replace(field, 'const ' + name + ': &str = "' + value + '";')
}
writeFileSync(file, source)
console.log("Verified employee sign-in and pinned " + release)

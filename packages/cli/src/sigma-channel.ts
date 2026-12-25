// Private development channel. Descriptor 0 belongs to the CLI even when piped.
// A dedicated descriptor, an exact invocation and a complete frame are all required.
import { fstatSync, writeSync } from "node:fs"
import { Socket } from "node:net"
import { desktopIdentity } from "@opencode/thape/sso"

const maximum = 8192

function frame(mode: string) {
  const header = Buffer.from("sigma-rune/1 " + mode + "\n")
  const bytes = Buffer.alloc(header.length + maximum + 1)
  const source = new Socket({ fd: 3, readable: true, writable: false })
  return new Promise<string>((resolve, reject) => {
    let size = 0
    const deadline = setTimeout(fail, 2500)
    function finish(token?: string) {
      clearTimeout(deadline)
      source.destroy()
      bytes.fill(0)
      if (token) return resolve(token)
      reject(new Error("Invalid private frame"))
    }
    function fail() { finish() }
    source.on("error", fail)
    source.on("data", (chunk: Buffer) => {
      if (size + chunk.length > bytes.length) return fail()
      size += chunk.copy(bytes, size)
      chunk.fill(0)
    })
    source.once("end", () => {
      if (!header.equals(bytes.subarray(0, header.length)) || bytes[size - 1] !== 10) return fail()
      const value = bytes.subarray(header.length, size - 1)
      if (value.some((byte) => byte < 33 || byte > 126)) return fail()
      finish(value.toString("ascii"))
    })
  })
}

// Explicit support distinguishes an unrestricted account from a pre-Meeting verifier.
export function sigmaRestrictions(hidden: readonly string[]) {
  return {
    meeting: !hidden.includes("plm-meeting"),
    hidden: hidden.filter((id) => ["7777", "cybros-bi", "plm-meeting", "build"].includes(id)),
  }
}

export async function sigmaChannel() {
  const channel = process.env.SIGMA_RUNE_CHANNEL
  const mode = process.env.SIGMA_RUNE_AUTH
  delete process.env.SIGMA_RUNE_CHANNEL
  delete process.env.SIGMA_RUNE_AUTH
  const args = process.argv.slice(2)
  const verify = args.length === 1 && args[0] === "--sigma-rune-verify"
  if (channel === undefined && !verify) return
  const port = Number(args[5])
  const serve = args.length === 6 && args.slice(0, 5).join(" ") === "serve --service --hostname 127.0.0.1 --port"
    && Number.isInteger(port) && port > 0 && port <= 65535 && String(port) === args[5]
    && process.env.OPENCODE_CHANNEL === "dev" && process.env.OPENCODE_DB === "opencode-eric_dev.db"
    && process.env.OPENCODE_TS_BIN === process.execPath
  if (process.platform !== "darwin" || channel !== "3:" + process.pid ||
    !((mode === "verify" && verify) || (mode === "serve" && serve)) ||
    process.env.THAPE_SSO_BEARER_API_KEY || process.env.THAPE_SSO_CLERK_CODE ||
    !fstatSync(0).isCharacterDevice() || !fstatSync(3).isFIFO()) process.exit(48)
  const token = await frame(mode)
  const identity = await desktopIdentity(token, mode).catch(() => ({ status: "unavailable" }) as const)
  if (verify) {
    const reply = identity.status === "verified"
      ? { status: identity.status, subject: identity.subject, ...sigmaRestrictions(identity.hidden) }
      : identity
    writeSync(1, JSON.stringify(reply))
    process.exit(0)
  }
  if (identity.status === "unavailable") process.exit(47)
  if (identity.status !== "verified") process.exit(46)
}

// The packaged desktop can check a candidate with the same embedded configuration
// as the serving process. No plugin runtime, provider setup or service is started.
export async function verifyDesktop() {
  if (
    process.argv.length !== 3 ||
    process.env.OPENCODE_CLIENT !== "desktop" ||
    (process.platform !== "darwin" && process.platform !== "win32") ||
    process.env.THAPE_SSO_BEARER_API_KEY
  ) process.exit(48)
  const identity = await desktopIdentity(await frame("verify"))
  writeSync(1, JSON.stringify(identity.status === "verified"
    ? { status: identity.status, subject: identity.subject }
    : identity))
}

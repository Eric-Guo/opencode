import { createRequire } from "node:module"
import { StringDecoder } from "node:string_decoder"
import { isSea } from "node:sea"
import type { spawn } from "@lydell/node-pty"
import type { Opts, Proc } from "./pty.js"

export type { Disp, Exit, Opts, Proc } from "./pty.js"

const pty = createRequire(import.meta.url)(process.env.OPENCODE_NODE_PTY_PATH ?? "@lydell/node-pty") as {
  spawn: typeof spawn
}

function spawnPty(file: string, args: string[], opts: Opts): Proc {
  const proc = pty.spawn(file, args, {
    ...opts,
    ...(opts.onBytes ? { encoding: null } : {}),
    ...(process.platform === "win32" && isSea() ? { useConptyDll: true } : {}),
  })
  const decoder = opts.onBytes ? new StringDecoder("utf8") : undefined
  let text: ((data: string) => void) | undefined

  return {
    pid: proc.pid,
    onData(listener) {
      if (!decoder) return proc.onData(listener)
      text = listener
      return proc.onData((data: string | Buffer) => {
        const bytes = typeof data === "string" ? Buffer.from(data) : data
        opts.onBytes?.(bytes)
        const chunk = decoder.write(bytes)
        if (chunk) listener(chunk)
      })
    },
    onExit(listener) {
      return proc.onExit((event) => {
        const rest = decoder?.end()
        if (rest) text?.(rest)
        listener(event)
      })
    },
    write(data) {
      proc.write(typeof data === "string" ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    },
    resize(cols, rows) {
      proc.resize(cols, rows)
    },
    kill(signal) {
      proc.kill(signal)
    },
  }
}

export { spawnPty as spawn }

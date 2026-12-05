import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { join } from "node:path"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Session } from "@opencode/core/session"
import { ShellSelect } from "@opencode/core/shell/select"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { offlineModels } from "../../core/test/fixture/models"
import { hostTools } from "../src/host"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { Pty } from "@opencode/core/pty"
import { AbsolutePath } from "@opencode/schema/schema"
import { APIError, type TaskRealtime } from "@cybros/agent"
import { tmpdir } from "node:os"
import { location } from "../../core/test/fixture/location"
import { testEffect } from "../../core/test/lib/effect"
import { terminalTools } from "../src/extensions"
import { RealtimePeer } from "../src/realtime"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Pty.node, Bus.node]), [
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(tmpdir()) }))),
    ),
  ]),
)
const terminalTest = process.platform === "win32" ? it.live.skip : it.live

// Real PTY and ICE/DTLS/SCTP prove the handler's ownership and byte-stream wiring together.
for (const canceled of [true, false])
  terminalTest(
    canceled
      ? "a claim terminal relays and replays invalid UTF-8 bytes from its real PTY"
      : "a claim terminal sends and drains its last output before reporting shell exit",
    () =>
      Effect.gen(function* () {
        const pty = yield* Pty.Service

        yield* Effect.promise(async () => {
          const owner = new AbortController()
          const offered = Promise.withResolvers<string>()
          const viewer = await RealtimePeer.create()
          const state: { value: TaskRealtime } = {
            value: {
              status: "active",
              reason: null,
              connection_id: null,
              offer_sdp: null,
              ice_servers: null,
              answer_sdp: null,
              max_age_ms: 1000,
            },
          }
          const work = terminalTools(tmpdir(), owner.signal, { pty: async () => pty })[0]!.execute(
            {},
            {
              workspace: "workspace",
              conversation: null,
              run: "run",
              task: "terminal",
              directory: tmpdir(),
              signal: owner.signal,
              realtime: {
                read: async () => state.value,
                offer: async (input) => {
                  expect(input.connection_id).toMatch(
                    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
                  )
                  state.value = { ...state.value, connection_id: input.connection_id, offer_sdp: input.sdp }
                  offered.resolve(input.sdp)
                  return state.value
                },
              },
            },
          )

          void work.catch(() => {})

          try {
            expect(await Effect.runPromise(pty.list())).toEqual([])
            const answer = await viewer.answer(await offered.promise)

            state.value = { ...state.value, answer_sdp: answer }

            const deadline = AbortSignal.timeout(10000)

            while (!viewer.poll(1000).ready) {
              deadline.throwIfAborted()
              await Bun.sleep(5)
            }

            viewer.send(JSON.stringify({ type: "resume", offset: 0 }))

            while (!(await Effect.runPromise(pty.list())).length) {
              deadline.throwIfAborted()
              await Bun.sleep(5)
            }

            const send = (id: number, data: Buffer) =>
              viewer.send(JSON.stringify({ type: "input", id, data: data.toString("base64") }))
            const read = async (offset: number, marker: Buffer) => {
              let output = Buffer.alloc(0)
              let cursor = offset
              while (!output.includes(marker)) {
                deadline.throwIfAborted()
                viewer.send(JSON.stringify({ type: "resume", offset: cursor }))

                for (const bytes of viewer.poll(1000).data) {
                  const frame = JSON.parse(bytes.toString()) as {
                    type: string
                    offset: number
                    data: string
                    to: number
                  }
                  if (frame.type === "gap") cursor = frame.to
                  if (frame.type === "output") {
                    const data = Buffer.from(frame.data, "base64")
                    if (frame.offset > cursor) throw new Error("Output skipped bytes.")
                    const fresh = data.subarray(cursor - frame.offset)
                    output = Buffer.concat([output, fresh])
                    cursor += fresh.length
                  }
                }

                await Bun.sleep(10)
              }
              return { output, cursor }
            }

            const command = canceled
              ? "stty raw -echo; printf 'NEXUS_%s_READY' BYTE; dd bs=1 count=1 2>/dev/null; stty sane\n"
              : "printf 'NEXUS_%s_OK\\n' TERMINAL; exit\n"
            send(1, Buffer.from(command))
            const marker = canceled ? Buffer.from("NEXUS_BYTE_READY") : Buffer.from("NEXUS_TERMINAL_OK")
            const first = await read(0, marker)
            const cursor = first.cursor

            if (canceled) {
              const [info] = await Effect.runPromise(pty.list())
              let text = ""
              const attached = await Effect.runPromise(
                pty.attach(info.id, {
                  cursor: -1,
                  onData: (chunk) => {
                    text += chunk
                  },
                  onEnd() {},
                }),
              )
              attached.activate()

              const invalid = Buffer.from([0xff])
              send(2, invalid)
              const live = await read(cursor, invalid)
              const offset = cursor + live.output.indexOf(invalid)
              const replayed = await read(offset, invalid)
              expect(replayed.output[0]).toBe(0xff)

              attached.detach()
              const textReplay = await Effect.runPromise(
                pty.attach(info.id, { cursor: attached.cursor, onData() {}, onEnd() {} }),
              )
              expect(text).toContain("�")
              expect(textReplay.replay).toBe(text)
              expect(textReplay.cursor - attached.cursor).toBe(text.length)
              textReplay.detach()
              owner.abort()
              await expect(work).rejects.toThrow()
            }
            if (!canceled) {
              viewer.send(JSON.stringify({ type: "resume", offset: cursor }))
              await expect(work).resolves.toEqual({ content: "Terminal exited." })
            }
            expect(await Effect.runPromise(pty.list())).toEqual([])
          } finally {
            owner.abort()
            await work.catch(() => {})
            await viewer.close()
          }
        })
      }),
    15000,
  )

const hostTest = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Session.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
  ]),
)
const shellTest = process.platform === "win32" ? hostTest.live.skip : hostTest.live

shellTest("Nexus terminals keep the location's login shell and add a repeating marker only for Bash", () =>
  Effect.gen(function* () {
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const locations = yield* LocationServiceMap.Service
    const sessions = yield* Session.Service
    const services = yield* locations.contextEffect(Location.Ref.make({ directory }))
    const shell = Context.get(services, ShellSelect.Service)
    const host = hostTools(locations, sessions)
    const pty = yield* Effect.promise(() => host.pty(directory))

    yield* Effect.promise(() => Bun.write(join(directory, ".bash_profile"), "printf '%s' NEXUS_LOGIN_PROFILE\n"))
    for (const command of ["/bin/bash", "/bin/sh"]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* shell.transform((editor) => editor.configure(command))
          const bash = command === "/bin/bash"
          const info = yield* Effect.acquireRelease(
            pty.create({
              cwd: directory,
              title: "Nexus",
              env: {
                HOME: directory,
                PS1: "NEXUS-PROMPT> ",
                PROMPT_COMMAND: bash ? "printf '%s' NEXUS_INHERITED" : "",
              },
            }),
            (info) => pty.remove(info.id).pipe(Effect.orDie),
          )
          expect(info.command).toBe(command)
          expect(info.args).toEqual(["-l"])

          let output = ""
          const ended = Promise.withResolvers<void>()
          const attachment = yield* pty.attach(info.id, {
            onData: (text) => {
              output += text
            },
            onEnd: () => ended.resolve(),
          })
          output = attachment.replay
          attachment.activate()
          yield* pty.write(info.id, "true\nexit\n")
          yield* Effect.promise(() => ended.promise)

          if (bash) {
            expect(output).toContain("NEXUS_LOGIN_PROFILE")
            expect(output.match(/NEXUS_INHERITED\x1b\]133;A\x07/g)).toHaveLength(2)
          }
          if (!bash) expect(output).not.toContain("\x1b]133;A\x07")
        }),
      )
    }
  }),
)

// A real STUN binding responder proves the inherited deployment server is actually used for gathering.
async function stunResponder() {
  const server = await Bun.udpSocket({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, message, port, address) {
        if (message.length < 20 || message.readUInt16BE(0) !== 0x0001 || message.readUInt32BE(4) !== 0x2112a442) return

        const response = Buffer.alloc(32)

        response.writeUInt16BE(0x0101, 0)
        response.writeUInt16BE(12, 2)
        message.copy(response, 4, 4, 20)
        response.writeUInt16BE(0x0020, 20)
        response.writeUInt16BE(8, 22)
        response.writeUInt8(1, 25)
        response.writeUInt16BE(port ^ 0x2112, 26)
        response.writeUInt32BE((ipv4(address) ^ 0x2112a442) >>> 0, 28)
        socket.send(response, port, address)
      },
    },
  })

  return server
}

function ipv4(address: string) {
  return address.split(".").reduce((acc, part) => (acc << 8) | Number(part), 0)
}

terminalTest(
  "a terminal without configured ICE servers inherits the handshake servers and retries through the relay",
  () =>
    Effect.gen(function* () {
      const pty = yield* Pty.Service

      yield* Effect.promise(async () => {
        const owner = new AbortController()
        const stun = await stunResponder()
        const offers: string[] = []
        const state: { value: TaskRealtime } = {
          value: {
            status: "active",
            reason: null,
            connection_id: null,
            offer_sdp: null,
            ice_servers: [{ urls: ["stun:127.0.0.1:" + stun.port] }],
            answer_sdp: null,
            max_age_ms: 1000,
          },
        }
        const work = terminalTools(tmpdir(), owner.signal, { pty: async () => pty })[0]!.execute(
          {},
          {
            workspace: "workspace",
            conversation: null,
            run: "run",
            task: "terminal",
            directory: tmpdir(),
            signal: owner.signal,
            realtime: {
              read: async () => state.value,
              offer: async (input) => {
                offers.push(input.sdp)
                if (offers.length === 1) throw new APIError("Unavailable", 503, "unavailable", null, null, null)

                state.value = { ...state.value, connection_id: input.connection_id, offer_sdp: input.sdp }
                return state.value
              },
            },
          },
        )

        void work.catch(() => {})

        try {
          const deadline = AbortSignal.timeout(10000)

          while (offers.length < 2) {
            deadline.throwIfAborted()
            await Bun.sleep(5)
          }

          expect(offers[0]).toContain("typ srflx")
          expect(offers[1]).not.toContain("typ host")
        } finally {
          owner.abort()
          await work.catch(() => {})
          stun.close()
        }
      })
    }),
  15000,
)

terminalTest(
  "a refused handshake ICE servers read closes the terminal signaling before any offer",
  () =>
    Effect.gen(function* () {
      const pty = yield* Pty.Service

      yield* Effect.promise(async () => {
        const owner = new AbortController()
        let reads = 0
        const offers: string[] = []
        const work = terminalTools(tmpdir(), owner.signal, { pty: async () => pty })[0]!.execute(
          {},
          {
            workspace: "workspace",
            conversation: null,
            run: "run",
            task: "terminal",
            directory: tmpdir(),
            signal: owner.signal,
            realtime: {
              read: async () => {
                reads++
                throw new APIError("Not found", 404, "not_found", null, null, null)
              },
              offer: async (input) => {
                offers.push(input.sdp)
                throw new Error("The closed handshake must not receive an offer.")
              },
            },
          },
        )

        void work.catch(() => {})

        try {
          const deadline = AbortSignal.timeout(5000)

          while (!reads) {
            deadline.throwIfAborted()
            await Bun.sleep(5)
          }

          await Bun.sleep(300)
          expect(reads).toBe(1)
          expect(offers).toEqual([])
        } finally {
          owner.abort()
          await expect(work).rejects.toThrow()
        }
      })
    }),
  10000,
)

import { isInvalidRequestError, OpenCode } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { Effect, Option, Schema } from "effect"
import { basename, resolve } from "node:path"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"

export default Runtime.handler(
  Commands.commands.nexus,
  Effect.fn("cli.nexus")(function* (input) {
    if (input.words.length && input.action !== "jobs" && input.action !== "persona")
      return yield* Effect.fail(new Error("Unexpected positional arguments."))
    if (input.action === "web-fetch") {
      if (Option.isNone(input.prompt)) return yield* Effect.fail(new Error("Use opencode nexus web-fetch URL [--raw]."))
      const url = input.prompt.value
      return yield* Effect.tryPromise(async (signal) => {
        const { Global } = await import("@opencode/util/global")
        const { operatorWebFetch } = await import("@opencode/nexus-runtime/web")
        await operatorWebFetch(url, resolve(Global.Path.data, "nexus-runtime"), input.raw, signal).then((response) => {
          process.stderr.write(response.status + "\n")
          process.stdout.write(response.body)
        }, reportError)
      })
    }
    const connect = ServerConnection.resolve({ mismatch: "ignore" }).pipe(
      Effect.map(
        (server) =>
          OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }).experimental.nexus,
      ),
    )
    if (input.action === "run") {
      const { RunOutput } = yield* Effect.promise(() => import("@opencode/nexus-runtime/run"))
      return yield* Effect.gen(function* () {
        const stop = new AbortController()
        const output = new RunOutput({
          format: input.outputFormat,
          print: input.print,
          terminal: process.stdout.isTTY,
          write: (text) => {
            process.stdout.write(text)
          },
          error: (text) => {
            process.stderr.write(text)
          },
        })
        let exit = 1
        const interrupt = (status: 130 | 143) => {
          if (stop.signal.aborted) return
          exit = status
          process.exitCode = status
          output.finish("idle")
          stop.abort()
        }
        const sigint = () => interrupt(130)
        const sigterm = () => interrupt(143)
        process.prependOnceListener("SIGINT", sigint)
        process.prependOnceListener("SIGTERM", sigterm)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            process.removeListener("SIGINT", sigint)
            process.removeListener("SIGTERM", sigterm)
            process.exitCode = exit
            output.finish(stop.signal.aborted ? "idle" : exit === 0 ? "done" : "error")
          }),
        )
        output.start()
        const nexus = yield* connect
        yield* Effect.tryPromise(async (signal) => {
          const requestSignal = AbortSignal.any([signal, stop.signal])
          try {
            const prompt = Option.getOrUndefined(input.prompt) ?? (await Bun.stdin.text())
            const attachments = await Promise.all(
              input.attach.map(async (path) => {
                const file = Bun.file(resolve(path))
                const result = await nexus.manage(
                  {
                    payload: {
                      action: "extension.call",
                      name: "application.upload",
                      input: {
                        name: basename(path),
                        mime: file.type,
                        content: Buffer.from(await file.arrayBuffer()).toString("base64"),
                      },
                    },
                  },
                  { signal: requestSignal },
                )
                return Schema.decodeUnknownSync(Schema.Struct({ public_id: Schema.String }))(result).public_id
              }),
            )
            for await (const event of nexus.run(
              {
                key: crypto.randomUUID(),
                prompt,
                workspace: Option.getOrUndefined(input.workspace),
                model: Option.getOrUndefined(input.model),
                runner: Option.getOrUndefined(input.runner),
                agent: Option.getOrUndefined(input.agent),
                directory: Option.getOrUndefined(input.directory),
                instructions: Option.getOrUndefined(input.instructions),
                attachments,
                code_mode: Option.getOrUndefined(input.codeMode),
                timeout_ms: Option.map(input.timeout, (seconds) => seconds * 1000).pipe(Option.getOrUndefined),
                until: Option.isSome(input.until)
                  ? { command: input.until.value, attempts: Option.getOrUndefined(input.attempts) }
                  : undefined,
              },
              { signal: requestSignal },
            )) {
              if (stop.signal.aborted) break
              exit = output.accept(event) ?? exit
            }
          } catch (error) {
            const interrupted = stop.signal.aborted
            exit =
              output.accept({
                type: "result",
                subtype: interrupted ? "canceled" : "failed",
                is_error: true,
                exit_status: interrupted ? exit : 1,
                status: "failed",
                reason: error instanceof Error ? error.message : "Run failed.",
                result: null,
              }) ?? 1
          }
        })
      }).pipe(Effect.scoped)
    }
    const nexus = yield* connect
    if (input.action === "persona") {
      return yield* Effect.tryPromise(async () => {
        const { runPersona } = await import("@opencode/nexus-runtime/persona")
        const args = [...Option.toArray(input.prompt), ...input.words]
        await runPersona(args, input.outputFormat === "json", (payload) => nexus.manage({ payload })).then(
          (result) => process.stdout.write(result),
          reportError,
        )
      })
    }
    if (input.action === "jobs") {
      if (Option.isNone(input.prompt))
        return yield* Effect.fail(new Error("Use opencode nexus jobs CONVERSATION [ACTION ...]."))
      const conversation = input.prompt.value
      return yield* Effect.tryPromise(async () => {
        const { runJobs } = await import("@opencode/nexus-runtime/jobs")
        await runJobs(
          conversation,
          input.words,
          {
            workspace: Option.getOrUndefined(input.workspace),
            model: Option.getOrUndefined(input.model),
            json: input.outputFormat === "json",
          },
          (command) =>
            nexus.manage({
              "x-nexus-origin": process.env.NEXUS_URL,
              "x-nexus-member-token": process.env.NEXUS_MEMBER_TOKEN,
              payload: command as Parameters<typeof nexus.manage>[0]["payload"],
            }),
        ).then((result) => process.stdout.write(result + "\n"), reportError)
      })
    }
    if (input.action === "settings") {
      const result = yield* Effect.tryPromise(() =>
        nexus.manage({
          payload: Option.isSome(input.json)
            ? {
                action: "settings.update",
                patch: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(
                  input.json.value,
                ),
              }
            : { action: "settings.read" },
        }),
      )
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
      return
    }
    if (input.action === "acp") {
      return yield* Effect.tryPromise(async () => {
        const { ndJsonStream, RequestError } = await import("@agentclientprotocol/sdk")
        const { Readable, Writable } = await import("node:stream")
        const { editor, authenticateEditorTerminal } = await import("@opencode/nexus-runtime/editor")
        const current = { status: await nexus.status() }
        const workspace = () => current.status.identity?.workspace ?? current.status.workspace
        const bindEnvironment = async (conversation: string, roots?: string[], fs?: Schema.MutableJson) => {
          await nexus.manage({
            payload: {
              action: "extension.call",
              name: "editor.environment.bind",
              input: {
                workspace: workspace(),
                conversation,
                ...(roots ? { root: roots[0], directories: roots.slice(1) } : {}),
                ...(fs !== undefined ? { fs } : {}),
              },
            },
          })
        }
        const authentication = {
          status: async () => (current.status = await nexus.status()),
          credential: async () => {
            if (process.env.NEXUS_URL === current.status.origin && process.env.NEXUS_MEMBER_TOKEN)
              return process.env.NEXUS_MEMBER_TOKEN

            const credential = await nexus
              .manage({ payload: { action: "extension.call", name: "editor.auth.credential", input: {} } })
              .catch((error: unknown) => {
                if (!isInvalidRequestError(error) || error.message !== "Connection has no member credential")
                  throw error

                throw RequestError.authRequired(
                  undefined,
                  "Set NEXUS_URL to the paired origin and NEXUS_MEMBER_TOKEN to your Human member token in the editor.",
                )
              })

            return Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(credential)
          },
          start: async () => {
            if (!current.status.origin) {
              const origin = Option.getOrUndefined(input.url) ?? process.env.NEXUS_URL
              const model = Option.getOrUndefined(input.model) ?? process.env.NEXUS_MODEL

              if (!origin || !model) throw new Error("Configure Nexus with --url and --model before authenticating.")

              current.status = await nexus.pair({
                origin,
                model,
                workspace: Option.getOrElse(input.workspace, () => ""),
                directory: resolve(Option.getOrElse(input.directory, () => process.cwd())),
              })
            }

            return Schema.decodeUnknownSync(
              Schema.Struct({ url: Schema.String, code: Schema.optional(Schema.String) }),
            )(await nexus.manage({ payload: { action: "extension.call", name: "editor.auth.start", input: {} } }))
          },
        }

        if (process.env.OPENCODE_NEXUS_ACP_AUTH === "1") {
          await authenticateEditorTerminal(
            authentication,
            (message) => {
              process.stdout.write(message + "\n")
            },
            AbortSignal.timeout(10 * 60000),
          ).catch(reportError)
          return
        }

        await editor(
          ndJsonStream(
            Writable.toWeb(process.stdout),
            Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
          ),
          current.status,
          "",
          {
            authentication,
            defaults: { mode: Option.getOrUndefined(input.mode), model: Option.getOrUndefined(input.model) },
            open: async (environment) =>
              Schema.decodeUnknownSync(Schema.Struct({ conversation: Schema.Struct({ public_id: Schema.String }) }))(
                await nexus.manage({
                  payload: {
                    action: "application.open",
                    environment,
                    model: Option.getOrUndefined(input.model),
                    key: crypto.randomUUID(),
                    runner: Option.getOrUndefined(input.runner),
                  },
                }),
              ).conversation.public_id,
            submit: async (submission, signal) => {
              const token = await authentication.credential()

              if (!token) throw new Error("A Human member token is required.")

              return Schema.decodeUnknownSync(Schema.Struct({ input: Schema.Struct({ public_id: Schema.String }) }))(
                await nexus.manage(
                  {
                    payload: {
                      action: "application.submit",
                      workspace: workspace(),
                      ...submission,
                      attachments: submission.attachments ? [...submission.attachments] : undefined,
                    },
                    "x-nexus-origin": current.status.origin,
                    "x-nexus-member-token": token,
                  },
                  { signal },
                ),
              ).input.public_id
            },
            skills: async (signal) =>
              Schema.decodeUnknownSync(
                Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
              )(await nexus.manage({ payload: { action: "application.skills" } }, { signal })),
            approve: async (approval, signal) => {
              const token = await authentication.credential()

              if (!token) throw new Error("A Human member token is required.")

              return Schema.decodeUnknownSync(
                Schema.Struct({ grant: Schema.optional(Schema.Struct({ refused: Schema.optional(Schema.String) })) }),
              )(
                await nexus.manage(
                  {
                    payload: { action: "application.approve", workspace: workspace(), ...approval },
                    "x-nexus-origin": current.status.origin,
                    "x-nexus-member-token": token,
                  },
                  { signal },
                ),
              )
            },
            bindRoots: bindEnvironment,
            setEnvironment: (conversation, port) =>
              bindEnvironment(
                conversation,
                port?.roots,
                port && (port.read || port.write)
                  ? {
                      url: port.url,
                      token: port.token,
                      session: port.session,
                      read: port.read,
                      write: port.write,
                      client: "ACP",
                    }
                  : null,
              ),
            modePolicy: async (conversation) => nexus.modes({ workspace: workspace(), conversation }),
            setCodeMode: async (conversation, enabled) => {
              await nexus.modes({ workspace: workspace(), conversation, patch: { code_mode: enabled } })
            },
            attachMcp: async (attachment) =>
              Schema.decodeUnknownSync(
                Schema.Struct({ tools: Schema.Array(Schema.String), issues: Schema.Array(Schema.String) }),
              )(
                await nexus.manage({
                  payload: {
                    action: "extension.call",
                    name: "editor.mcp.attach",
                    input: {
                      workspace: workspace(),
                      conversation: attachment.conversation,
                      cwd: attachment.cwd,
                      servers: Schema.decodeUnknownSync(Schema.MutableJson)(attachment.servers),
                    },
                  },
                }),
              ),
            detachMcp: async (conversation) => {
              await nexus.manage({
                payload: {
                  action: "extension.call",
                  name: "editor.mcp.detach",
                  input: { workspace: workspace(), conversation },
                },
              })
            },
          },
        )
      })
    }
    if (input.action === "pair") {
      if (Option.isNone(input.url) || Option.isNone(input.model))
        return yield* Effect.fail(new Error("Pairing requires --url and --model."))
      const settings = {
        origin: input.url.value,
        model: input.model.value,
        workspace: Option.getOrElse(input.workspace, () => ""),
        directory: resolve(Option.getOrElse(input.directory, () => process.cwd())),
      }
      const status = yield* Effect.tryPromise(async () => {
        if (!input.apiKeyStdin) return nexus.pair(settings)
        const keys = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ access_token: Schema.NonEmptyString, executor_access_token: Schema.NonEmptyString }),
          ),
        )(await Bun.stdin.text())
        return Schema.decodeUnknownSync(
          Schema.Struct({ pairing: Schema.optional(Schema.Struct({ url: Schema.String, code: Schema.String })) }),
        )(await nexus.manage({ payload: { action: "connection.import", ...settings, ...keys } }))
      })
      if (status.pairing) process.stdout.write(status.pairing.url + "\n" + status.pairing.code + "\n")
      return
    }
    if (input.action === "login") {
      const login = yield* Effect.tryPromise(() => nexus.login())
      process.stdout.write(login.url + "\n")
      return
    }
    if (input.action === "logout") {
      yield* Effect.tryPromise(() => nexus.logout())
      return
    }
    if (input.action === "manage") {
      yield* Effect.tryPromise(async () => {
        if (Option.isNone(input.json)) throw new Error("Provide a Nexus command using --json.")

        const { NexusCommand } = await import("@opencode/protocol/nexus-command")
        const command = Schema.decodeUnknownSync(Schema.fromJsonString(NexusCommand))(input.json.value)
        const result = await nexus.manage({
          "x-nexus-origin": process.env.NEXUS_URL,
          "x-nexus-member-token": process.env.NEXUS_MEMBER_TOKEN,
          payload: command as Parameters<typeof nexus.manage>[0]["payload"],
        })

        process.stdout.write(
          (command.action === "application.memory" && command.format !== "json" && typeof result === "string"
            ? result
            : JSON.stringify(result, null, 2)) + "\n",
        )
      })
      return
    }
    const result = yield* Effect.tryPromise(async () => {
      if (input.action === "extensions") return nexus.extensions()
      if (input.action === "configure") {
        if (Option.isNone(input.json)) throw new Error("Provide an extension configuration change using --json.")

        const { Nexus } = await import("@opencode/schema/nexus")

        return nexus.configureExtension(
          Schema.decodeUnknownSync(Schema.fromJsonString(Nexus.ExtensionChange))(input.json.value) as Parameters<
            typeof nexus.configureExtension
          >[0],
        )
      }
      if (input.action === "disconnect") return nexus.disconnect()
      if (input.action === "schedules" || input.action === "memory" || input.action === "mcp")
        return nexus.catalog({ kind: input.action, after: Option.getOrUndefined(input.after) })
      if (input.action === "account") return nexus.account()
      if (input.action === "runners") return nexus.runners()
      return nexus.status()
    })
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  }),
)

function reportError(error: unknown) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n")
  process.exitCode = 1
}

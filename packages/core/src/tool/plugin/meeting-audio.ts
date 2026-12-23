export * as MeetingAudioTool from "./meeting-audio.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { desktopProviderEnabled, desktopTranscription, ssoHideAgents } from "@opencode/thape/sso"
import { Effect, Schema } from "effect"
import { readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { Permission } from "../../permission.js"

const name = "audio_transcriptions"
const input = Schema.Struct({
  file_path: Schema.optional(Schema.String),
  file: Schema.optional(Schema.Array(Schema.Number)),
})

export const Plugin = {
  id: "opencode.tool.meeting-audio",
  effect: Effect.fn("MeetingAudioTool.Plugin")(function* (ctx: Context) {
    const directory = ctx.location.directory
    const config = process.env.OPENCODE_CONFIG_DIR
    if (!desktopProviderEnabled("opencode") || ssoHideAgents().includes("plm-meeting")) return
    if (!config || directory !== path.resolve(config, "../work/agent-plm-meeting")) return
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          description:
            "Transcribe an MP3, WAV or M4A in the Meeting workspace. Use file_path. Never put audio bytes in a prompt. Return the transcript with any supplied speaker labels.",
          input,
          output: Schema.String,
          execute: (args, context) =>
            Effect.gen(function* () {
              if (context.agent !== "plm-meeting" || (args.file_path === undefined) === (args.file === undefined))
                return yield* new ToolFailure({ message: "Select one Meeting recording." })
              yield* permission
                .assert({
                  action: name,
                  resources: [args.file_path ?? "recording.mp3"],
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                .pipe(
                  Effect.mapError((error) => new ToolFailure({ message: "Meeting recording access denied", error })),
                )
              const output = yield* Effect.tryPromise({
                try: async (signal) => {
                  // Recorded bytes arrive directly from the audio handler. Model retries use a file mention.
                  if (args.file)
                    return desktopTranscription(
                      new Blob([new Uint8Array(args.file)], { type: "audio/mpeg" }),
                      "recording.mp3",
                      signal,
                    )
                  const file = await realpath(path.resolve(directory, args.file_path!))
                  if (path.dirname(file) !== directory) throw new Error("Outside Meeting workspace")
                  const extension = path.extname(file).toLowerCase()
                  const type = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav" }[extension]
                  if (!type) throw new Error("Unsupported Meeting recording")
                  const bytes = await readFile(file, { signal })
                  return desktopTranscription(new Blob([bytes], { type }), "recording" + extension, signal)
                },
                catch: () =>
                  new ToolFailure({ message: "Transcription failed. Check the saved recording before retrying." }),
              })
              return { output, content: output }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

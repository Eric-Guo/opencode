export * as AudioRecordingNode from "./audio-node"

import type { RecorderOptions, RecorderStatus } from "@mixtint/audio-recorder-node"
import { Effect, Layer } from "effect"
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { AudioRecording } from "./audio"

export interface Options extends Omit<RecorderOptions, "nativeAddonPath"> {
  readonly nativeAddonPath?: string
}

export function layer(options: Options = {}, scope?: string) {
  const directory = path.join(homedir(), "sigma-recordings", scope ?? "local")
  return Layer.effect(
    AudioRecording.Service,
    Effect.acquireRelease(
      Effect.gen(function* () {
        const recorderModule = yield* Effect.tryPromise({
          try: () => import("@mixtint/audio-recorder-node"),
          catch: (cause) =>
            new AudioRecording.Error({
              code: "AUDIO_BACKEND_UNAVAILABLE",
              message: "Could not load the audio recording backend.",
              cause,
            }),
        })
        // Only a verified managed profile can offer persisted captures through the recording API.
        const pending = scope ? yield* Effect.tryPromise(() => recover(directory)) : new Map<string, Capture>()
        const recorder = recorderModule.createRecorder(options)
        const failure = (cause: unknown) =>
          cause instanceof recorderModule.RecorderError
            ? new AudioRecording.Error({ code: cause.code, message: cause.message, cause })
            : new AudioRecording.Error({
                code: "CAPTURE_START_FAILED",
                message: cause instanceof Error ? cause.message : String(cause),
                cause,
              })
        const service = AudioRecording.Service.of({
          status: Effect.sync(() => {
            const current = recorder.status()
            const capture = pending.values().next().value
            if (current.recordingID || !capture) return current
            return { ...current, ...capture.status }
          }),
          release: (recordingID) => {
            const capture = pending.get(recordingID)
            if (!capture) return Effect.try({ try: () => recorder.release(recordingID), catch: failure })
            return Effect.tryPromise({ try: () => unlink(capture.file), catch: failure }).pipe(
              Effect.map(() => void pending.delete(recordingID)),
            )
          },
          start: Effect.gen(function* () {
            const current = recorder.status()
            if (current.state === "recording") {
              yield* Effect.logDebug("audio recording start repeated", { recordingID: current.recordingID })
              return { status: current, created: false }
            }
            // Starting a new capture discards the addon's retained result, including
            // one whose Stop reply never reached the client that was saving it.
            if (current.state === "completed" && current.recordingID)
              return yield* new AudioRecording.Error({
                code: "RECORDER_BUSY",
                message: "Save and release the previous recording before starting another.",
              })
            const status = yield* Effect.tryPromise({ try: () => recorder.start(), catch: failure })
            yield* Effect.logInfo("audio recording started", {
              recordingID: status.recordingID,
              backend: status.backend,
            })
            return { status, created: true }
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError("audio recording start failed", { code: error.code, message: error.message }),
            ),
          ),
          stop: (recordingID) => {
            const capture = pending.get(recordingID)
            if (capture)
              return Effect.tryPromise({ try: () => readFile(capture.file), catch: failure }).pipe(
                Effect.map((data) => ({
                  data,
                  status: { ...recorder.status(), ...capture.status, mp3Bytes: data.length },
                })),
              )
            return Effect.tryPromise({ try: () => recorder.stop(recordingID), catch: failure }).pipe(
              Effect.map((data) => ({ data, status: recorder.status() })),
              Effect.tap((result) =>
                Effect.logInfo("audio recording stopped", {
                  recordingID,
                  durationMs: result.status.durationMs,
                  size: result.data.byteLength,
                  endReason: result.status.endReason,
                  errorCode: result.status.errorCode,
                }),
              ),
              Effect.tapError((error) =>
                Effect.logError("audio recording stop failed", {
                  recordingID,
                  code: error.code,
                  message: error.message,
                }),
              ),
            )
          },
        })
        yield* Effect.logInfo("audio recording backend initialized", {
          backend: "@mixtint/audio-recorder-node",
          nativeAddon: options.nativeAddonPath === undefined ? "packaged" : "extracted",
        })
        return { recorder, service }
      }),
      ({ recorder, service }) => shutdown(directory, recorder.status(), service, () => recorder.dispose()),
    ).pipe(Effect.map((value) => value.service)),
  )
}

type Capture = {
  file: string
  status: Pick<RecorderStatus, "state" | "active" | "recordingID" | "startedAt" | "durationMs" | "progress">
}

async function recover(directory: string) {
  const pending = new Map<string, Capture>()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const files = await readdir(directory, { withFileTypes: true })
  for (const file of files
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()) {
    const match = /^(\d+)-(\d+)-([a-f0-9-]{36})\.mp3$/.exec(file)
    if (!match) continue
    const recordingID = match[3]
    pending.set(recordingID, {
      file: path.join(directory, file),
      status: {
        state: "completed",
        active: false,
        recordingID,
        startedAt: Number(match[1]),
        durationMs: Number(match[2]),
        progress: file,
      },
    })
  }
  return pending
}

function shutdown(
  directory: string,
  status: RecorderStatus,
  service: AudioRecording.Interface,
  dispose: () => Promise<void>,
) {
  const persist =
    (status.active || status.state === "completed") && status.recordingID
      ? service.stop(status.recordingID).pipe(
          Effect.flatMap((result) =>
            Effect.tryPromise(async () => {
              await mkdir(directory, { recursive: true, mode: 0o700 })
              const name = [
                status.startedAt ?? Date.now(),
                Math.round(result.status.durationMs),
                status.recordingID,
              ].join("-")
              const file = path.join(directory, name + ".mp3")
              // Publish only complete files. A lost Stop reply is retriable until the caller releases this ID.
              await writeFile(file + ".pending", result.data, { flag: "wx", mode: 0o600 })
              await rename(file + ".pending", file)
            }),
          ),
          Effect.tap(() =>
            Effect.logInfo("persisted unreleased audio recording during shutdown", { recordingID: status.recordingID }),
          ),
          Effect.catchCause((cause) =>
            Effect.logError("failed to persist unreleased audio recording during shutdown", {
              recordingID: status.recordingID,
              cause,
            }),
          ),
        )
      : Effect.void
  return persist.pipe(
    Effect.andThen(
      Effect.tryPromise(dispose).pipe(
        Effect.catchCause((cause) => Effect.logError("failed to dispose audio recording backend", { cause })),
      ),
    ),
  )
}

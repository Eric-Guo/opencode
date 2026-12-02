import { Context, Effect, Layer, ManagedRuntime, Queue, Schema } from "effect"
import { Rpc, RpcClient, type RpcClientError, RpcGroup, type RpcMessage } from "effect/rpc"
import {
  ClipboardImage,
  CybrosCurrentUser,
  DesktopBytes,
  FilePickerOptions,
  PickedFiles,
  ServerReadyData,
  type DesktopAPI,
  type FileApplications,
} from "./desktop-contract.js"

export {
  CybrosCurrentUser,
  FilePickerOptions,
  PickedFiles,
  ServerReadyData,
  type DesktopAPI,
} from "./desktop-contract.js"

const AppAwaitInitialization = Rpc.make("AppAwaitInitialization", { success: ServerReadyData })
const AppGetCybrosCurrentUser = Rpc.make("AppGetCybrosCurrentUser", {
  success: Schema.NullOr(CybrosCurrentUser),
})
const AppSetBackgroundColor = Rpc.make("AppSetBackgroundColor", { payload: { color: Schema.String } })
const FilesOpenFilePicker = Rpc.make("FilesOpenFilePicker", {
  payload: { options: Schema.optionalKey(FilePickerOptions) },
  success: Schema.NullOr(PickedFiles),
})
const FilesReadPickedFile = Rpc.make("FilesReadPickedFile", {
  payload: { token: Schema.String, path: Schema.String },
  success: DesktopBytes,
})
const FilesReleasePickedFiles = Rpc.make("FilesReleasePickedFiles", { payload: { token: Schema.String } })
const FilesReadClipboardImage = Rpc.make("FilesReadClipboardImage", { success: Schema.NullOr(ClipboardImage) })
const FilesOpenPath = Rpc.make("FilesOpenPath", {
  payload: { path: Schema.String, application: Schema.optionalKey(Schema.String) },
  success: Schema.NullOr(Schema.String),
})
const FilesRevealPath = Rpc.make("FilesRevealPath", { payload: { path: Schema.String }, success: Schema.Boolean })
const AppCheckAppExists = Rpc.make("AppCheckAppExists", {
  payload: { appName: Schema.String },
  success: Schema.Boolean,
})
const DesktopRpcs = RpcGroup.make(
  FilesOpenPath,
  FilesRevealPath,
  AppCheckAppExists,
  AppAwaitInitialization,
  AppGetCybrosCurrentUser,
  AppSetBackgroundColor,
  FilesOpenFilePicker,
  FilesReadPickedFile,
  FilesReleasePickedFiles,
  FilesReadClipboardImage,
)

export type DesktopAPIWithFileApplications = DesktopAPI & FileApplications

type DesktopRpcClient = RpcClient.FromGroup<typeof DesktopRpcs, RpcClientError.RpcClientError>
class DesktopClient extends Context.Service<DesktopClient, DesktopRpcClient>()("opencode/thape/DesktopClient") {}

/** Opens only the desktop methods the embedding renderer uses. The preload owns native File paths. */
export function createDesktopApi(
  port: Promise<MessagePort>,
  page: EventTarget & { electron?: { getPathForFile(file: File): string } },
  options?: { fileApplications: true },
): DesktopAPIWithFileApplications {
  const protocol = Layer.unwrap(Effect.promise(() => port).pipe(Effect.map(clientProtocol)))
  const runtime = ManagedRuntime.make(
    Layer.effect(DesktopClient, RpcClient.make(DesktopRpcs)).pipe(Layer.provide(protocol)),
  )
  const call = <A, E>(run: (client: DesktopRpcClient) => Effect.Effect<A, E>) =>
    runtime.runPromise(Effect.flatMap(DesktopClient, run))

  page.addEventListener("pagehide", () => void runtime.dispose(), { once: true })

  const api: DesktopAPIWithFileApplications = {
    awaitInitialization: () => call((client) => client.AppAwaitInitialization()),
    getCybrosCurrentUser: () => call((client) => client.AppGetCybrosCurrentUser()),
    openPath: (path, application?: string) => {
      const payload = options?.fileApplications && application !== undefined ? { path, application } : { path }

      return call((client) => client.FilesOpenPath(payload)).then((error) => error ?? undefined)
    },
    openFilePicker: (options) => call((client) => client.FilesOpenFilePicker(options ? { options } : {})),
    readPickedFile: (token, path) => call((client) => client.FilesReadPickedFile({ token, path })).then(toArrayBuffer),
    releasePickedFiles: (token) => call((client) => client.FilesReleasePickedFiles({ token })),
    getPathForFile: (file) => page.electron?.getPathForFile(file) ?? "",
    readClipboardImage: () =>
      call((client) => client.FilesReadClipboardImage()).then((image) =>
        image ? { ...image, buffer: toArrayBuffer(image.buffer) } : null,
      ),
    setBackgroundColor: (color) => call((client) => client.AppSetBackgroundColor({ color })),
  }

  if (!options?.fileApplications) return api

  return {
    ...api,
    revealPath: (path) => call((client) => client.FilesRevealPath({ path })),
    checkAppExists: (appName) => call((client) => client.AppCheckAppExists({ appName })),
  }
}

const toArrayBuffer = (bytes: Uint8Array) => new Uint8Array(bytes).buffer

// Match the desktop host's structured-clone protocol. MessagePack bytes are not RPC
// envelopes to that host and leave initialization waiting without a response.
function clientProtocol(value: MessagePort) {
  return Layer.effect(
    RpcClient.Protocol,
    Effect.gen(function* () {
      const inbound = yield* Queue.unbounded<RpcMessage.FromServerEncoded>()
      const receive = (event: MessageEvent<RpcMessage.FromServerEncoded>) => {
        Queue.offerUnsafe(inbound, event.data)
      }

      value.addEventListener("message", receive)
      value.start()

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          value.removeEventListener("message", receive)
          value.close()
        }),
      )

      return RpcClient.Protocol.of({
        codecFor: Schema.toCodecJson,
        // Each port belongs to one client. Buffer replies until its receiver starts.
        run: (_id, write) => Effect.forever(Effect.flatMap(Queue.take(inbound), write)),
        send: (_id, request) => Effect.sync(() => value.postMessage(request)),
        supportsAck: true,
        supportsTransferables: false,
      })
    }),
  )
}

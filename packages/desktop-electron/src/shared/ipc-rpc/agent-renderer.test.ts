import { expect, test } from "bun:test"
import { Data, Predicate, Schema } from "effect"
import type { RpcMessage } from "effect/rpc"
import { createDesktopApi } from "@opencode/desktop-bridge/desktop-renderer"
import { FilesReadClipboardImage, FilesReadPickedFile } from "./files"

const reply = Data.taggedEnum<
  RpcMessage.ResponseExitEncoded | Extract<RpcMessage.ResponseExitEncoded["exit"], { _tag: "Success" }>
>()

test.each(["host", "legacy"] as const)("agent renderers accept %s file and clipboard replies", async (version) => {
  const { port1, port2 } = new MessageChannel()
  const page = new EventTarget()
  const api = createDesktopApi(Promise.resolve(port2), page)
  const bytes = Uint8Array.of(9, 128, 255, 1, 9).subarray(1, 4)
  const image = { buffer: bytes, width: 1, height: 1 }
  const legacy = "gP8B"

  const replies = new Map<string, unknown>([
    [
      "FilesReadPickedFile",
      version === "host" ? Schema.encodeSync(Schema.toCodecJson(FilesReadPickedFile.successSchema))(bytes) : legacy,
    ],
    [
      "FilesReadClipboardImage",
      version === "host"
        ? Schema.encodeSync(Schema.toCodecJson(FilesReadClipboardImage.successSchema))(image)
        : { ...image, buffer: legacy },
    ],
  ])

  port1.onmessage = (event: MessageEvent<RpcMessage.FromClientEncoded>) => {
    const message = event.data

    if (!Predicate.isTagged(message, "Request")) return

    port1.postMessage(reply.Exit({ requestId: message.id, exit: reply.Success({ value: replies.get(message.tag) }) }))
  }

  try {
    const file = await api.readPickedFile!("picker", "file")
    const clipboard = await api.readClipboardImage!()
    expect([...new Uint8Array(file)]).toEqual([128, 255, 1])
    expect(clipboard && { ...clipboard, buffer: [...new Uint8Array(clipboard.buffer)] }).toEqual({
      width: 1,
      height: 1,
      buffer: [128, 255, 1],
    })
    expect(api.revealPath).toBeUndefined()
  } finally {
    page.dispatchEvent(new Event("pagehide"))
    port1.close()
    port2.close()
  }
})

import { defineCli } from "../../cli/run"
import { assistant, event, server, textStep } from "./fixture"

// A non-UTF-8 payload catches consumers that round-trip the decoded bytes through text.
const image = {
  type: "file",
  id: "img_1",
  mime: "image/png",
  filename: "results/diagram.png",
  url: "data:image/png;base64,iVBORw0KGgo=",
  native: { provider: { marker: "kept" } },
}
const remote = { ...image, url: "https://example.invalid/diagram.png" }
const second = { type: "file", id: "asset2", mime: "application/octet-stream", url: "data:;base64,AP8=" }

export function generated(
  source: "live" | "history" | "both" | "url" | "multiple" | "reused",
  format: "text" | "json",
) {
  const files = source === "multiple" ? [image, second] : [source === "url" ? remote : image]
  // Redelivery of the same file in one message is a duplicate. The same ID in another message is new.
  const live = source === "history" ? [] : source === "multiple" ? [...files, image] : files
  const messages = [
    assistant([{ type: "text", text: "Result" }, ...files]),
    ...(source === "reused" ? [assistant([image], { id: "msg_b" })] : []),
  ]
  const paths = files.map((file) => ({
    base64: "home/.local/share/opencode/generated/ses_run/" + ("filename" in file ? "diagram.png" : file.id),
  }))
  return defineCli({
    args: format === "json" ? ["run", "--format", "json", "draw"] : ["run", "draw"],
    server: server({
      events: () =>
        textStep(
          "Result",
          live.map((file, i) => event("session.file.generated", { assistantMessageID: "msg_a", file }, 15 + i)),
        ),
      messages: source === "live" ? [] : messages,
    }),
    collect: paths,
    validate(record) {
      if (record.exit !== 0) return "generation failed"
      const saved = format === "text" && source !== "url"
      for (const [i, file] of files.entries()) {
        const bytes = saved ? file.url.split(",")[1] : null
        if (record.files?.[paths[i].base64] !== bytes) return "unexpected file contents for " + file.id
      }
      const outputs = source === "reused" ? [image, image] : files
      if (format === "text") {
        const lines = outputs.map((file, i) =>
          saved ? "<root>/" + paths[source === "reused" ? 0 : i].base64 : file.url,
        )
        if (record.stdout !== ["Result", ...lines, ""].join("\n")) return "unexpected generated paths or order"
        return
      }
      const expected = outputs.map((file, i) => {
        const messageID = source === "reused" && i === 1 ? "msg_b" : "msg_a"
        const timestamp = source === "history" || messageID === "msg_b" ? 20 : 15 + i
        const part = { ...file, sessionID: "ses_run", messageID }
        return JSON.stringify({ type: "file", timestamp, sessionID: "ses_run", part })
      })
      const lines = record.stdout.split("\n").filter((line) => line.startsWith('{"type":"file",'))
      if (!Bun.deepEquals(lines, expected)) return "unexpected file records or order"
    },
  })
}

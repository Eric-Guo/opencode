import { expect, test } from "bun:test"
import { checksum } from "@opencode/util/encode"
import { rawMessageFile } from "./raw-message-file"

test("projects a message as a named, indented JSON file with a content cache key", () => {
  const contents = `{
  "type": "idle",
  "id": "message-1",
  "time": {
    "created": 123
  },
  "outcome": "succeeded"
}`

  expect(rawMessageFile({ type: "idle", id: "message-1", time: { created: 123 }, outcome: "succeeded" })).toEqual({
    name: "idle-message-1.json",
    contents,
    cacheKey: checksum(contents),
  })
})

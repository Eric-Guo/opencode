import type { SessionMessageInfo } from "@opencode/client/promise"
import { checksum } from "@opencode/util/encode"

export function rawMessageFile(message: SessionMessageInfo) {
  const contents = JSON.stringify(message, null, 2)

  return { name: `${message.type}-${message.id}.json`, contents, cacheKey: checksum(contents) }
}

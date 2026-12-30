import type ParcelWatcher from "@parcel/watcher"
import { mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

// Parcel's fs-events snapshot stores a journal cursor without walking the workspace.
// The live stream stays open while a second stream recovers a dropped batch.
export async function subscribeFSEvents(
  native: typeof ParcelWatcher,
  directory: string,
  callback: ParcelWatcher.SubscribeCallback,
  options: ParcelWatcher.Options,
) {
  const scratch = await mkdtemp(path.join(tmpdir(), "opencode-fsevents-")).catch(() => undefined)
  const cleanup = () => (scratch ? rm(scratch, { recursive: true, force: true }) : undefined)
  const cursor = scratch && path.join(scratch, "cursor")
  const saved =
    cursor &&
    (await native.writeSnapshot(directory, cursor, options).then(
      () => true,
      () => false,
    ))
  const root: ParcelWatcher.Event = { type: "update", path: directory }
  let closed = false
  let queued = false
  let pending = Promise.resolve()

  const recover = async () => {
    queued = false
    if (closed || !cursor) return
    // Take the next cursor before replay so drops during replay have no gap.
    // Even if the old journal expired, future drops can use the fresh cursor.
    const next = cursor + ".next"
    await native.writeSnapshot(directory, next, options)
    const updates = await native.getEventsSince(directory, cursor, options).finally(() => rename(next, cursor))
    if (!closed) callback(null, updates.length ? updates : [root])
  }

  const handle: ParcelWatcher.SubscribeCallback = (error, updates) => {
    if (closed) return
    if (!error?.message.includes("File system must be re-scanned")) return callback(error, updates)
    if (!saved) return callback(error, [...updates, root])
    if (updates.length) callback(null, updates)
    if (queued) return
    queued = true
    pending = pending.then(recover).catch((cause) => {
      if (!closed) callback(cause, [root])
    })
  }

  const subscription = await native.subscribe(directory, handle, options).catch(async (error) => {
    await cleanup()
    throw error
  })
  return {
    async unsubscribe() {
      closed = true
      await subscription.unsubscribe().finally(() => pending.then(cleanup))
    },
  }
}

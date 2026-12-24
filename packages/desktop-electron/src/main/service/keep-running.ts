import { rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { BACKGROUND_NOTICE_SHOWN_KEY, KEEP_SERVICE_RUNNING_KEY } from "../storage/keys"
import { getStore } from "../storage/store"

/** Whether the background service outlives the app when it quits. On unless the user turned it off. */
export function getKeepServiceRunning() {
  return getStore().get(KEEP_SERVICE_RUNNING_KEY) !== false
}

export function setKeepServiceRunning(enabled: boolean) {
  getStore().set(KEEP_SERVICE_RUNNING_KEY, enabled)

  if (process.env.SIGMA_LITE_ROOT) syncKeepRunning(process.env.SIGMA_LITE_ROOT, enabled)
}

export function syncKeepRunning(root: string, enabled: boolean) {
  const marker = path.join(root, "stop-idle")

  if (enabled) return rmSync(marker, { force: true })
  writeFileSync(marker, "", { mode: 0o600 })
}

export function getBackgroundNoticeShown() {
  return getStore().get(BACKGROUND_NOTICE_SHOWN_KEY) === true
}

export function setBackgroundNoticeShown() {
  getStore().set(BACKGROUND_NOTICE_SHOWN_KEY, true)
}

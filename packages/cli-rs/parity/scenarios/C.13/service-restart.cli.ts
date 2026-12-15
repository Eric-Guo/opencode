// A version mismatch must stop the old service before attempting a replacement.
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { defineCli } from "../../cli/run"
import { failedService, registration } from "./service"

export default defineCli({
  ...failedService(true),
  setup: async (root) => {
    const file = path.join(root, registration)
    await mkdir(path.dirname(file), { recursive: true })
    const old = Bun.spawn(["bun", path.join(import.meta.dir, "old-service.ts"), file], {
      stdio: ["ignore", "pipe", "inherit"],
    })
    if ((await old.stdout.getReader().read()).done) throw new Error("the old service did not register")
  },
})

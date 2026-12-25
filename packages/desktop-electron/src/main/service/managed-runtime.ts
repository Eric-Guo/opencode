import { createHash } from "node:crypto"
import { constants, createReadStream, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { chmod, copyFile, mkdtemp, rename, rm } from "node:fs/promises"
import path from "node:path"
import { profile } from "@opencode/thape/managed"
import { Flock } from "../../../../util/src/flock"

export type Runtime = { binary: string; adapter: string }

type Image = { path: string; sha256: string }

// Both the service's credential lookup and the Windows lease holder need the
// adapter beside the running image, even while the installer replaces the app.
export async function managedRuntime(
  root: string,
  build: { packaged: boolean; service: Image; adapter: Image },
  install: boolean,
) {
  if (!build.packaged) return { binary: build.service.path, adapter: build.adapter.path }

  // Serialize same-release upgrades. Replacing a second time would invalidate
  // the executable inode the other client just verified for its service.
  await using _ = await Flock.acquire("sigma-runtime", {
    dir: path.join(root, "cache"),
    staleMs: 10000,
    timeoutMs: 20000,
  })

  const cli = path.join(root, "../cli")
  const helpers = path.join(cli, "sigma-lite")

  if (install) mkdirSync(cli, { recursive: true, mode: 0o700 })
  checkPath(cli, true)

  if (process.platform === "win32") {
    if (!install) checkPath(helpers, true)
    profile(helpers, build.adapter.path)
  } else if (install) mkdirSync(helpers, { recursive: true, mode: 0o700 })
  checkPath(helpers, true)

  const adapter = await stage(build.adapter, helpers, install)
  const binary = await stage(build.service, cli, install)

  return { binary, adapter }
}

function checkPath(file: string, directory: boolean) {
  const stat = lstatSync(file, { throwIfNoEntry: false })

  if (!directory && !stat) return false

  if (
    !stat ||
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    realpathSync.native(file) !== file ||
    (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o022))
  )
    throw new Error("Invalid managed runtime path")

  return process.platform === "win32" || !!(stat.mode & 0o100)
}

export async function digest(file: string) {
  const hash = createHash("sha256")

  for await (const chunk of createReadStream(file)) hash.update(chunk)

  return hash.digest("hex")
}

async function stage(image: Image, directory: string, install: boolean) {
  const file = path.join(directory, path.basename(image.path))

  if (checkPath(file, false) && (await digest(file)) === image.sha256) return file

  // Never repair an image underneath a registered owner. Only a cold start
  // may publish the bytes from the verified package.
  if (!install) throw new Error("Running service image differs from the package")

  const temp = await mkdtemp(path.join(directory, ".stage-"))
  const copy = path.join(temp, "image")

  try {
    await copyFile(image.path, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)

    if (process.platform !== "win32") await chmod(copy, 0o700)

    if ((await digest(copy)) !== image.sha256) throw new Error("Invalid managed runtime copy")

    await rename(copy, file)

    return file
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

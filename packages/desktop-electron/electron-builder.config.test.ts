import { isString, isObject } from "effect/Predicate"
import { expect, test } from "bun:test"
import { statSync } from "node:fs"
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Arch, type Configuration } from "electron-builder"
import { getConfig } from "./electron-builder.config"
import { CLI_BINARIES, nodePtyPackage } from "./script/utils"
import { verifyPreviewBinding } from "./script/preview-binding"
import { machOExecutable } from "./test/fixture/macho"

// Use electron-builder's matcher so the tests also cover its glob and directory traversal semantics.
const { FileMatcher } = createRequire(import.meta.resolve("electron-builder"))("app-builder-lib/out/fileMatcher")

const channels = [
  { channel: "dev", appId: "ai.opencode.desktop" },
  { channel: "beta", appId: "ai.opencode.desktop.beta" },
  { channel: "prod", appId: "ai.opencode.desktop" },
] as const

function load(channel: string, target?: string): Configuration {
  const previous = process.env.OPENCODE_CHANNEL
  const previousTarget = process.env.OPENCODE_TARGET
  process.env.OPENCODE_CHANNEL = channel

  if (target !== undefined) process.env.OPENCODE_TARGET = target
  else delete process.env.OPENCODE_TARGET

  try {
    return getConfig()
  } finally {
    delete process.env.OPENCODE_CHANNEL
    delete process.env.OPENCODE_TARGET

    if (previous !== undefined) process.env.OPENCODE_CHANNEL = previous

    if (previousTarget !== undefined) process.env.OPENCODE_TARGET = previousTarget
  }
}

function trimFilter(dir: string, config: Configuration) {
  return new FileMatcher(dir, "", (value: string) => value, [
    "**/*",
    ...(Array.isArray(config.files) ? config.files : []).filter(
      (value): value is string => isString(value) && value.startsWith("!"),
    ),
  ]).createFilter()
}

test.each(channels)("channel identity for $channel", ({ channel, appId }) => {
  const config = load(channel)
  expect(config.appId).toBe(appId)
  // Every published channel updates from its own feed on the update service, one byte range per request.
  expect(config.publish).toEqual({
    provider: "generic",
    url: `https://cybros.thape.com.cn/system/opencode/desktop/${channel}`,
    channel: "latest",
    useMultipleRangeRequest: false,
  })
  expect(config.extraMetadata?.desktopName).toBe(`${appId}.desktop`)
  // The executable must never end in `.desktop`: libappimage resolves the
  // AppImage's desktop entry by globbing `*.desktop`, and an ELF matching
  // that glob breaks integration (anomalyco/opencode#51867).
  expect(config.linux?.executableName).toBe(appId.replace(/\.desktop$/, ""))
  expect(config.linux?.executableName).not.toMatch(/\.desktop$/)
  // The installed `.desktop` filename still derives from `desktopName` so
  // window association (StartupWMClass/desktop file basename) is unchanged.
  expect(config.linux?.syncDesktopName).toBe(true)
  expect(config.linux?.desktop?.entry?.StartupWMClass).toBe(appId)

  for (const fpm of [config.deb?.fpm, config.rpm?.fpm]) {
    expect(fpm).toContainEqual(expect.stringContaining(`/usr/share/metainfo/${appId}.metainfo.xml`))
    expect(
      fpm?.some((entry) => entry.endsWith("opencode-desktop.desktop=/usr/share/applications/opencode-desktop.desktop")),
    ).toBe(channel === "prod")
  }

  // Shared Electron binaries must not ship /usr/lib/.build-id links that collide with other Electron RPMs.
  // fpm rejects flags after the first src=dest mapping, so the flag must come first.
  expect(config.rpm?.fpm?.[0]).toBe("--rpm-rpmbuild-define=_build_id_links none")
  expect(config.deb?.fpm).not.toContain("--rpm-rpmbuild-define=_build_id_links none")
})

test.each([
  { channel: "dev", inspect: false },
  { channel: "beta", inspect: true },
  { channel: "prod", inspect: false },
])("Electron fuses for $channel", ({ channel, inspect }) => {
  // Absent keys keep Electron's defaults: NODE_OPTIONS stays on, the asar and file: fuses stay as they are.
  expect(load(channel).electronFuses).toEqual({
    enableCookieEncryption: true,
    runAsNode: false,
    enableNodeCliInspectArguments: inspect,
    resetAdHocDarwinSignature: true,
  })
})

test("legacy Linux launcher stays hidden", async () => {
  const desktop = await Bun.file(path.join(import.meta.dirname, "resources/linux/opencode-desktop.desktop")).text()
  expect(desktop).toContain("Exec=/opt/OpenCode/ai.opencode %U")
  expect(desktop).toContain("Icon=ai.opencode")
  expect(desktop).toContain("StartupWMClass=ai.opencode.desktop")
  expect(desktop).toContain("NoDisplay=true")
})

test.each(channels)("macOS bundle for $channel", ({ channel }) => {
  const config = load(channel)
  expect(config.mac?.icon).toBe(
    channel === "prod" ? "resources/icons/icon.icon" : `icons/${channel === "dev" ? "prod" : channel}/icon.icns`,
  )
  expect(config.dmg?.icon).toBe(channel === "prod" ? "resources/icons/icon.icns" : undefined)
  // The prod override must keep the rest of the shared macOS settings.
  expect(config.mac?.target).toEqual(["dir"])

  for (const key of [
    "NSMicrophoneUsageDescription",
    "NSCameraUsageDescription",
    "NSLocalNetworkUsageDescription",
    "NSDocumentsFolderUsageDescription",
    "NSDesktopFolderUsageDescription",
    "NSDownloadsFolderUsageDescription",
    "NSNetworkVolumesUsageDescription",
    "NSRemovableVolumesUsageDescription",
  ])
    expect(config.mac?.extendInfo?.[key], key).toMatch(/\S/)
})

test.each(channels)("macOS afterPack updates the icon and executable UUID for $channel", async ({ channel }) => {
  const config = load(channel)
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-mac-icon-"))
  const appInfo = { productFilename: "TestApp", version: "1.0.0" }
  const contents = path.join(dir, `${appInfo.productFilename}.app`, "Contents")
  const resources = path.join(contents, "Resources")
  const executable = path.join(contents, "MacOS", appInfo.productFilename)
  const original = machOExecutable()

  try {
    await mkdir(resources, { recursive: true })
    await Bun.write(path.join(resources, "icon.icns"), "stale")
    await Bun.write(executable, original)

    // afterPack verifies the architecture of its unpacked binding, including in cross-platform icon tests.
    const binding = `darwin-${process.arch}`
    const pkg = await previewPackage(resources, binding, "beside")
    await Bun.write(path.join(pkg, `ffi-rs.${binding}.node`), original)

    if (channel === "dev") await Bun.write(path.join(resources, "opencode-cli"), original)

    if (!config.afterPack) throw new Error("Missing afterPack hook")

    // SAFETY: The macOS afterPack path only reads these context fields.
    const context = {
      appOutDir: dir,
      arch: process.arch === "arm64" ? Arch.arm64 : Arch.x64,
      electronPlatformName: "darwin",
      packager: { appInfo, getResourcesDir: () => resources },
    } as Parameters<NonNullable<Configuration["afterPack"]>>[0]

    await config.afterPack(context)

    expect(Buffer.from(await Bun.file(executable).arrayBuffer())).not.toEqual(original)

    const channelDir = channel === "dev" ? "prod" : channel
    const expected = path.join(import.meta.dirname, "icons", channelDir, "icon.icns")
    const actual = path.join(resources, "icon.icns")
    expect(Bun.hash(await Bun.file(actual).arrayBuffer())).toBe(Bun.hash(await Bun.file(expected).arrayBuffer()))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("the production Icon Composer package references its bundled artwork", async () => {
  const icon = await Bun.file(path.join(import.meta.dirname, "icons/prod/icon.icon/icon.json")).json()
  expect(icon["supported-platforms"]).toEqual({ squares: ["macOS"] })
  const image = icon.groups[0].layers[0]["image-name"]
  expect(await Bun.file(path.join(import.meta.dirname, "icons/prod/icon.icon/Assets", image)).exists()).toBe(true)
})

test("shared packaging defaults", async () => {
  const config = load("dev")
  // Packaging runs in secretless build jobs; the release workflow signs and notarizes afterwards.
  expect(config.mac?.sign).toBeUndefined()
  expect(config.mac?.notarize).toBeUndefined()
  expect(config.win?.signtoolOptions).toBeUndefined()
  expect(config.dmg?.sign).not.toBe(true)
  expect(config.mac?.extendInfo?.NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac).toBe(true)
  const include = path.join(import.meta.dirname, "resources/windows/installer.nsh")
  expect(config.nsis?.include).toBe(include)
  expect(await Bun.file(include).exists()).toBe(true)
  expect(config.files).toContain("!resources/opencode-cli*")
})

test("trims external dependencies without excluding runtime files", () => {
  const fileStats = statSync(import.meta.filename)
  const dirStats = statSync(import.meta.dirname)
  const filter = trimFilter(import.meta.dirname, load("dev"))

  for (const prefix of ["node_modules/", "node_modules/parent/node_modules/"]) {
    const included = (file: string, stats = fileStats) => filter(path.join(import.meta.dirname, prefix, file), stats)

    // One file for each excluded pattern, including each brace alternative.
    for (const file of [
      "@zip.js/zip.js/dist/zip.js",
      ...["index.cjs", "index.min.js", "index-fflate.js", "deno.json", "eslint.config.mjs"].map(
        (name) => `@zip.js/zip.js/${name}`,
      ),
      ...["d.ts", "d.cts", "d.mts", "d.ts.map", "d.cts.map", "d.mts.map", "js.map", "cjs.map", "mjs.map"].map(
        (extension) => `unrelated/dist/index.${extension}`,
      ),
      "ajv/lib/core.ts",
      "ajv-formats/src/formats.ts",
      "zod/src/index.ts",
      "puppeteer-core/src/puppeteer-core.ts",
      "puppeteer-core/lib/es5-iife/puppeteer-core-browser.js",
      "devtools-protocol/json/browser_protocol.json",
      "devtools-protocol/pdl/browser_protocol.pdl",
      "third-party-web/dist/domain-map.csv",
      "third-party-web/.yarn/install-state.gz",
      "third-party-web/lib/index.test.js",
      "third-party-web/lib/__snapshots__/index.test.js.snap",
      "js-yaml/dist/js-yaml.js",
      "js-yaml/dist/js-yaml.min.js",
      "js-yaml/dist/js-yaml.mjs.map",
      "js-yaml/bin/js-yaml.js",
    ]) {
      expect(included(file)).toBe(false)
    }

    for (const file of [
      "@zip.js/zip.js/index.js",
      "@zip.js/zip.js/lib/z-worker-inline.js",
      "electron-updater/out/main.js",
      "electron-updater/out/MacUpdater.js",
      "electron-updater/out/NsisUpdater.js",
      "electron-updater/out/providers/GitHubProvider.js",
      "builder-util-runtime/out/httpExecutor.js",
      "ajv/dist/ajv.js",
      "ajv/dist/refs/json-schema-draft-07.json",
      "ajv-formats/dist/formats.js",
      "zod/index.js",
      "zod/index.cjs",
      "zod/v4/core/index.js",
      "puppeteer-core/lib/puppeteer/puppeteer-core.js",
      "puppeteer-core/lib/puppeteer/cdp/CDPSession.js",
      "devtools-protocol/package.json",
      "third-party-web/lib/index.js",
      "third-party-web/lib/create-entity-finder-api.js",
      "third-party-web/lib/subsets/nostats.js",
      "third-party-web/dist/entities.json",
      "third-party-web/dist/entities-nostats.json",
      "lighthouse/dist/report/standalone.js",
      "lighthouse/shared/localization/locales/en-US.json",
      "lighthouse/shared/localization/locales/zh.json",
      "js-yaml/index.js",
      "js-yaml/dist/js-yaml.mjs",
      "unrelated/dist/index.js",
      "unrelated/dist/index.cjs",
      "unrelated/dist/data.json",
      "unrelated/src/index.ts",
      ...["@zip.js/zip.js", "electron-updater", "builder-util-runtime", "ajv", "ajv-formats", "js-yaml"].flatMap(
        (name) => [`${name}/package.json`, `${name}/LICENSE`],
      ),
    ]) {
      expect(included(file)).toBe(true)
    }

    expect(included("@zip.js/zip.js/dist", dirStats)).toBe(false)
    expect(included("@zip.js/zip.js/lib", dirStats)).toBe(true)

    for (const directory of [
      "zod/src",
      "puppeteer-core/src",
      "puppeteer-core/lib/es5-iife",
      "devtools-protocol/json",
      "devtools-protocol/pdl",
      "third-party-web/.yarn",
      "third-party-web/lib/__snapshots__",
    ])
      expect(included(directory, dirStats)).toBe(false)
  }

  for (const item of CLI_BINARIES) {
    const targetFilter = trimFilter(import.meta.dirname, load("prod", item.target))
    const active = nodePtyPackage(item.target)

    for (const candidate of CLI_BINARIES) {
      const pkg = nodePtyPackage(candidate.target)
      const included = targetFilter(path.join(import.meta.dirname, "node_modules", pkg, "lib/index.js"), fileStats)
      expect(included).toBe(pkg === active)
    }
  }
})

async function previewPackage(resources: string, binding: string, layout: "beside" | "nested") {
  const modules = path.join(resources, "app.asar.unpacked/node_modules")
  const name = `@yuuang/ffi-rs-${binding}`
  const pkg = path.join(layout === "nested" ? path.join(modules, "ffi-rs/node_modules") : modules, name)
  const addon = `ffi-rs.${binding}.node`

  await Bun.write(
    path.join(modules, "ffi-rs/package.json"),
    JSON.stringify({ main: "index.js", optionalDependencies: { [name]: "1.3.7" } }),
  )
  await Bun.write(path.join(modules, "ffi-rs/index.js"), "module.exports = {}")
  await Bun.write(path.join(pkg, "package.json"), JSON.stringify({ main: addon, version: "1.3.7" }))

  return pkg
}

// The loader finds its binding beside it or, as an isolated install may lay it out, nested under it.
test.each([
  ["darwin", "arm64", "darwin-arm64", "beside"],
  ["darwin", "x64", "darwin-x64", "beside"],
  ["win32", "arm64", "win32-arm64-msvc", "beside"],
  ["win32", "x64", "win32-x64-msvc", "beside"],
  ["win32", "x64", "win32-x64-msvc", "nested"],
  ["darwin", "arm64", "darwin-arm64", "nested"],
] as const)(
  "packaging %s/%s requires its unpacked preview addon, %s the loader",
  async (platform, arch, binding, layout) => {
    const resources = await realpath(await mkdtemp(path.join(os.tmpdir(), "preview-pack-")))
    const name = `@yuuang/ffi-rs-${binding}`
    const addon = `ffi-rs.${binding}.node`

    try {
      const pkg = await previewPackage(resources, binding, layout)

      if (platform === process.platform && arch === process.arch) {
        const source = createRequire(import.meta.resolve("ffi-rs")).resolve(name)
        await cp(source, path.join(pkg, addon))
        await verifyPreviewBinding(resources, platform, arch)
        // A binding of another version than the loader declares is not the one it was built against.
        await Bun.write(path.join(pkg, "package.json"), JSON.stringify({ main: addon, version: "1.3.2" }))
        await expect(verifyPreviewBinding(resources, platform, arch)).rejects.toThrow(addon)
        await Bun.write(path.join(pkg, "package.json"), JSON.stringify({ main: addon, version: "1.3.7" }))
        await rm(path.join(pkg, addon))
      }

      await expect(verifyPreviewBinding(resources, platform, arch)).rejects.toThrow(addon)
      await Bun.write(path.join(pkg, addon), "not a native library")
      await expect(verifyPreviewBinding(resources, platform, arch)).rejects.toThrow(addon)
    } finally {
      await rm(resources, { recursive: true, force: true })
    }
  },
)

// Linux names an open file through /proc, so a Linux package loads no binding and needs none.
test.each(["arm64", "x64"] as const)("packaging linux/%s needs no preview addon", async (arch) => {
  const resources = await realpath(await mkdtemp(path.join(os.tmpdir(), "preview-pack-")))

  try {
    await verifyPreviewBinding(resources, "linux", arch)
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})

test.each(channels)("excludes source maps while retaining runnable assets ($channel)", async ({ channel }) => {
  const config = await load(channel)

  for (const files of [config.files, config.win?.files]) {
    const filter = trimFilter(import.meta.dirname, { files })

    for (const directory of ["out/main", "out/renderer/assets", "out/renderer/sigma-agents/assets"]) {
      for (const name of ["index.js", "worker.js", "style.css", "office.wasm", "NotoSansSC.otf"]) {
        expect(filter(path.join(import.meta.dirname, directory, name), statSync(import.meta.filename))).toBe(true)
        expect(filter(path.join(import.meta.dirname, directory, `${name}.map`), statSync(import.meta.filename))).toBe(
          false,
        )
      }
    }
  }

  const resources = Array.isArray(config.extraResources) ? config.extraResources : []

  for (const source of ["../../resources/thape-config", "../../resources/thape-config/node_modules"]) {
    const entry = resources.find((item) => isObject(item) && item.from === source)

    if (!entry || isString(entry)) throw new Error(`Missing packaging entry: ${source}`)

    const filter = new FileMatcher(import.meta.dirname, "", (value: string) => value, entry.filter).createFilter()
    const prefix = source.endsWith("node_modules") ? "" : "node_modules/"

    for (const extension of ["js", "cjs", "mjs", "css", "ts", "cts", "mts"]) {
      const file = path.join(import.meta.dirname, prefix, "dependency/dist", `index.${extension}`)
      expect(filter(file, statSync(import.meta.filename))).toBe(true)
      expect(filter(`${file}.map`, statSync(import.meta.filename))).toBe(false)
    }

    expect(filter(path.join(import.meta.dirname, "plugins/index.ts"), statSync(import.meta.filename))).toBe(true)
  }
})

test("the trimmed Zip.js package can still export compressed logs", async () => {
  const config = load("dev")
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-zip-package-"))
  const source = path.dirname(fileURLToPath(import.meta.resolve("@zip.js/zip.js/package.json")))
  const filter = trimFilter(dir, config)

  try {
    await cp(source, dir, {
      recursive: true,
      filter: (file) =>
        filter(path.join(dir, "node_modules/@zip.js/zip.js", path.relative(source, file)), statSync(file)),
    })
    const zip = await import(pathToFileURL(path.join(dir, "index.js")).href)
    const writer = new zip.ZipWriter(new zip.BlobWriter("application/zip"))
    await writer.add("desktop.log", new zip.BlobReader(new Blob(["diagnostic log\n".repeat(100)])))
    const reader = new zip.ZipReader(new zip.BlobReader(await writer.close()))
    const entries = await reader.getEntries()
    expect(entries.map((entry: { filename: string }) => entry.filename)).toEqual(["desktop.log"])
    expect(entries[0].compressionMethod).toBe(8)
    expect(await entries[0].getData(new zip.TextWriter())).toBe("diagnostic log\n".repeat(100))
    await reader.close()
    await zip.terminateWorkers()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each(channels)("bundles the CLI only in development ($channel)", async ({ channel }) => {
  const config = await load(channel)
  const cli = { from: "resources/", to: "", filter: ["opencode-cli", "opencode-cli.exe"] }
  expect(config.files).toContain("!resources/opencode-cli*")

  if (channel === "dev") {
    expect(config.extraResources).toContainEqual(cli)

    return
  }

  expect(config.extraResources).not.toContainEqual(cli)
})

test("excludes native dependencies for other platforms and Windows architectures", () => {
  for (const target of CLI_BINARIES.filter((item) => item.os === "win32")) {
    const config = load("prod", target.rustTarget)

    expect(config.win?.files).toEqual(
      expect.arrayContaining([
        "!**/node_modules/@ff-labs/fff-bin-darwin-arm64{,/**/*}",
        "!**/node_modules/@lydell/node-pty-linux-x64{,/**/*}",
        "!**/node_modules/@parcel/watcher-android-arm64{,/**/*}",
        "!**/node_modules/@yuuang/ffi-rs-linux-arm64-gnu{,/**/*}",
      ]),
    )

    const filter = trimFilter(import.meta.dirname, { files: config.win?.files })

    for (const cpu of ["arm64", "x64"]) {
      for (const pkg of [
        `@ff-labs/fff-bin-win32-${cpu}`,
        `@lydell/node-pty-win32-${cpu}`,
        `@parcel/watcher-win32-${cpu}`,
        `@yuuang/ffi-rs-win32-${cpu}-msvc`,
      ]) {
        expect(
          filter(path.join(import.meta.dirname, "node_modules", pkg, "index.js"), statSync(import.meta.filename)),
        ).toBe(cpu === target.cpu)
      }
    }
  }
})

test("bundled config excludes repository instructions and retains runtime files", async () => {
  const config = await load("dev")
  const resources = Array.isArray(config.extraResources) ? config.extraResources : []
  const entry = resources.find((item) => isObject(item) && item.from === "../../resources/thape-config")

  if (!entry || isString(entry)) throw new Error("Missing config packaging entry")
  const filter = new FileMatcher(import.meta.dirname, "", (value: string) => value, entry.filter).createFilter()
  const include = (name: string) => filter(path.join(import.meta.dirname, name), statSync(import.meta.filename))
  expect(entry.to).toBe("thape-config")
  expect(include(".git")).toBe(false)
  expect(include("AGENTS.md")).toBe(false)
  expect(include("opencode.json")).toBe(true)
  expect(include("plugin/index.ts")).toBe(true)
  expect(include("node_modules/effect/dist/index.js")).toBe(true)
  expect(include("node_modules/.bin/semver")).toBe(false)
})

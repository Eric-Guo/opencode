import checksums from "electron/checksums.json"
import { Match } from "effect"

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { Arch, type Configuration } from "electron-builder"
import { NativeArch } from "../../script/native-arch"
import { DESKTOP_NATIVE_ENGLISH } from "@opencode/app/i18n/desktop-native"
import { CLI_BINARIES, getCliResourcePath, getCurrentCli, nodePtyPackage } from "./script/utils"
import { readCliAssets } from "./src/shared/cli-assets"
import { previewBinding, verifyPreviewBinding } from "./script/preview-binding"
import { setMachOUuid } from "./script/macho-uuid"

const execFileAsync = promisify(execFile)

const packageDir = path.dirname(fileURLToPath(import.meta.url))

const thapeConfigDir = path.join(packageDir, "resources", "thape-config")

const generatedDir = path.join(packageDir, "out", "generated")

const qa = process.env.OPENCODE_SIGMA_QA_STAGE

const appFiles = [
  ...(qa
    ? [
        "package.json",
        {
          from: path.join(qa, "out"),
          to: "out",
          filter: ["**/*", "!**/*.map", "!main/cli-assets.json", "!main/windows-cli/**"],
        },
      ]
    : ["out/**/*"]),
  "resources/**/*",
  // Keep source maps in the build output for diagnostics, outside the shipped application.
  "!out/**/*.map",
  "!out/main/windows-cli/**",
  "!resources/opencode-cli*",
  "!resources/thape-config/**",
  "!resources/icons/**",
  // Log export imports Zip.js as ESM. Keep index.js and lib, including its inline worker.
  "!**/node_modules/@zip.js/zip.js/dist{,/**/*}",
  "!**/node_modules/@zip.js/zip.js/{index.cjs,index.min.js,index-fflate.js,deno.json,eslint.config.mjs}",
  // Nothing executes type declarations or source maps, and every entry costs startup time: the
  // main process parses the whole asar header before it runs any JavaScript.
  "!**/node_modules/**/*.d.{ts,cts,mts}",
  "!**/node_modules/**/*.d.{ts,cts,mts}.map",
  "!**/node_modules/**/*.{js,cjs,mjs}.map",
  // These packages execute compiled JavaScript, not their sources.
  "!**/node_modules/ajv/lib{,/**/*}",
  "!**/node_modules/ajv-formats/src{,/**/*}",
  "!**/node_modules/{zod,puppeteer-core}/src{,/**/*}",
  // Lighthouse uses Puppeteer's Node entry and compiled protocol code, not browser bundles or protocol definitions.
  "!**/node_modules/puppeteer-core/lib/es5-iife{,/**/*}",
  "!**/node_modules/devtools-protocol/{json,pdl}{,/**/*}",
  // third-party-web reads its entity JSON at runtime; the CSV, Yarn cache and test fixtures are build inputs.
  "!**/node_modules/third-party-web/dist/domain-map.csv",
  "!**/node_modules/third-party-web/.yarn{,/**/*}",
  "!**/node_modules/third-party-web/lib/**/*.test.js",
  "!**/node_modules/third-party-web/lib/__snapshots__{,/**/*}",
  // Keep js-yaml's CommonJS sources and dist/js-yaml.mjs ESM entry, not browser bundles or its CLI.
  "!**/node_modules/js-yaml/dist/{js-yaml.js,js-yaml.min.js,*.map}",
  "!**/node_modules/js-yaml/bin{,/**/*}",
]

const windowsNativeExclusions = [
  "@ff-labs/fff-bin-android-arm64",
  "@ff-labs/fff-bin-darwin-arm64",
  "@ff-labs/fff-bin-darwin-x64",
  "@ff-labs/fff-bin-linux-arm64-gnu",
  "@ff-labs/fff-bin-linux-arm64-musl",
  "@ff-labs/fff-bin-linux-x64-gnu",
  "@ff-labs/fff-bin-linux-x64-musl",
  "@lydell/node-pty-darwin-arm64",
  "@lydell/node-pty-darwin-x64",
  "@lydell/node-pty-linux-arm64",
  "@lydell/node-pty-linux-x64",
  "@parcel/watcher-android-arm64",
  "@parcel/watcher-darwin-arm64",
  "@parcel/watcher-darwin-x64",
  "@parcel/watcher-freebsd-x64",
  "@parcel/watcher-linux-arm-glibc",
  "@parcel/watcher-linux-arm-musl",
  "@parcel/watcher-linux-arm64-glibc",
  "@parcel/watcher-linux-arm64-musl",
  "@parcel/watcher-linux-x64-glibc",
  "@parcel/watcher-linux-x64-musl",
  "@parcel/watcher-win32-ia32",
  "@msgpackr-extract/msgpackr-extract-darwin-arm64",
  "@msgpackr-extract/msgpackr-extract-darwin-x64",
  "@msgpackr-extract/msgpackr-extract-linux-arm",
  "@msgpackr-extract/msgpackr-extract-linux-arm64",
  "@msgpackr-extract/msgpackr-extract-linux-x64",
  "@yuuang/ffi-rs-android-arm64",
  "@yuuang/ffi-rs-darwin-arm64",
  "@yuuang/ffi-rs-darwin-x64",
  "@yuuang/ffi-rs-linux-arm-gnueabihf",
  "@yuuang/ffi-rs-linux-arm64-gnu",
  "@yuuang/ffi-rs-linux-arm64-musl",
  "@yuuang/ffi-rs-linux-x64-gnu",
  "@yuuang/ffi-rs-linux-x64-musl",
  "@yuuang/ffi-rs-win32-ia32-msvc",
].map((packageName) => `!**/node_modules/${packageName}{,/**/*}`)

// The Electron 42 packaging update briefly installed Linux launchers/icons under
// "opencode-desktop". Keep that hidden desktop entry around so existing GNOME/KDE
// pins still resolve after the canonical app id changes back to ai.opencode.desktop.
const legacyDesktopEntry = path.join(packageDir, "resources", "linux", "opencode-desktop.desktop")

const legacyDesktopEntryFpm = `${legacyDesktopEntry}=/usr/share/applications/opencode-desktop.desktop`

// rpmbuild adds /usr/lib/.build-id links for every ELF file. The bundled Electron
// binaries are byte-identical across apps on the same Electron version, so those
// links collide with other Electron RPMs (Slack, Unity Hub, ...) and rpm/zypper
// refuse to install or update. They only serve debuginfo lookup, so skip them.
// fpm only accepts flags before the first src=dest mapping, so keep this first.
const rpmNoBuildIdLinksFpm = "--rpm-rpmbuild-define=_build_id_links none"

const metainfoFpm = (appId: string) =>
  `${path.join(packageDir, "resources", `${appId}.metainfo.xml`)}=/usr/share/metainfo/${appId}.metainfo.xml`

// Dev and beta package every commit, so they trade about 5% (deb) and 17% (rpm) larger files for xz -1, which
// compresses the payload about 3x faster than the deb default (-3) and 5x faster than the rpm default (-9).
const previewCompressionFpm = (target: "deb" | "rpm") => [`--${target}-compression-level`, "1"]

function resolveChannel() {
  const raw = process.env.OPENCODE_CHANNEL

  if (raw === "dev" || raw === "beta" || raw === "prod") return raw

  if (raw === "latest") return "prod"

  return "dev"
}

const APP_IDS = {
  dev: "ai.opencode.desktop",
  beta: "ai.opencode.desktop.beta",
  prod: "ai.opencode.desktop",
} as const

// libappimage (used by AppImageLauncher) resolves the .desktop entry inside an
// AppImage by globbing `*.desktop` at the squashfs root. If the main
// executable itself ends in `.desktop` (prod appId `ai.opencode.desktop`), the
// ELF binary matches the glob and is parsed as a desktop entry, so
// integration fails with `Malformed desktop entry: Unexpected char '\x7f' at 0`
// (0x7F is the first byte of the ELF magic).
// https://github.com/anomalyco/opencode/issues/51867
// Strip a trailing `.desktop` so the executable can never collide with the
// desktop-entry glob. Beta/dev appIds end in `.beta`/`.dev` and are unaffected.
function linuxExecutableName(appId: string): string {
  return appId.replace(/\.desktop$/, "")
}

const getBase = (appId: string, updateUrl: string): Configuration => {
  const target = getCurrentCli()
  const binding = previewBinding(target.os, target.cpu)
  const desktopName = `${appId}.desktop`

  const windowsArchitectureExclusions = Match.value(target.rustTarget)
    .pipe(
      Match.when("x86_64-pc-windows-msvc", () => [
        "@ff-labs/fff-bin-win32-arm64",
        "@lydell/node-pty-win32-arm64",
        "@parcel/watcher-win32-arm64",
        "@yuuang/ffi-rs-win32-arm64-msvc",
      ]),
      Match.when("aarch64-pc-windows-msvc", () => [
        "@ff-labs/fff-bin-win32-x64",
        "@lydell/node-pty-win32-x64",
        "@msgpackr-extract/msgpackr-extract-win32-x64",
        "@parcel/watcher-win32-x64",
        "@yuuang/ffi-rs-win32-x64-msvc",
      ]),
      Match.orElse(() => []),
    )
    .map((packageName) => `!**/node_modules/${packageName}{,/**/*}`)

  const channel = resolveChannel()
  const iconChannel = channel === "dev" ? "prod" : channel
  const iconDir = `icons/${iconChannel}`
  const shared = !qa && channel === "dev" ? readCliAssets(path.join(packageDir, "out/main")) : undefined

  // Keep only the target platform's node-pty prebuild when cross-packaging with --cpu=*.
  const platformFiles = [
    ...appFiles,
    ...(shared ? Object.keys(shared.files).map((file) => `!out/renderer/${file}`) : ["!out/main/cli-assets.json"]),
    `!**/node_modules/@yuuang/ffi-rs-!(${binding}){,/**/*}`,
    ...CLI_BINARIES.filter((item) => item.os !== target.os || item.cpu !== target.cpu).map(
      (item) => `!**/node_modules/@lydell/node-pty-${item.os}-${item.cpu}{,/**/*}`,
    ),
  ]

  return {
    artifactName: "SigmaAgents-${os}-${arch}-${version}.${ext}",
    // Native dependencies are shipped as platform-specific prebuilt packages. Rebuilding them
    // prevents packaging another platform because node-gyp does not support cross-compilation.
    npmRebuild: false,
    // Use the pinned Electron package checksums even when GitHub is unavailable.
    electronDownload: { force: false, checksums },
    beforePack: async () => {
      if (qa) {
        if (!path.isAbsolute(qa) || channel !== "dev" || !process.env.OPENCODE_VERSION)
          throw new Error("Private staging requires an absolute directory and versioned dev build")
        const receipt = JSON.parse(await readFile(path.join(qa, "resources/sigma-lite/lite-build.json"), "utf8"))

        if (receipt.version !== process.env.OPENCODE_VERSION || !receipt.runtime)
          throw new Error("Mismatched private stage")

        for (const entry of ["7777", "plm-meeting", "nexus-ui"])
          await stat(path.join(qa, "out/renderer/sigma-agents", entry + ".html"))

        return
      }

      if (shared) {
        const binary = await readFile(path.join(packageDir, getCliResourcePath(target)))

        if (createHash("sha256").update(binary).digest("hex") !== shared.sha256)
          throw new Error("The bundled CLI changed since the renderer was built. Run bun run build again.")
      }

      if (!process.env.OPENCODE_NIX_BUILD) await execFileAsync("bun", ["install", "--cwd", thapeConfigDir])

      // The CLI build can install target binaries without linking the desktop workspace's optional dependencies.
      if (target.os !== process.platform || target.cpu !== process.arch) {
        await execFileAsync(
          "bun",
          [
            "install",
            "--frozen-lockfile",
            "--ignore-scripts",
            "--filter=@opencode/desktop",
            `--os=${process.platform}`,
            `--os=${target.os}`,
            `--cpu=${process.arch}`,
            `--cpu=${target.cpu}`,
          ],
          { cwd: packageDir },
        )
      }

      await mkdir(generatedDir, { recursive: true })
      await writeFile(
        path.join(generatedDir, "app-update.yml"),
        `provider: generic\nurl: ${updateUrl}\nchannel: latest\nuseMultipleRangeRequest: false\n`,
        "utf8",
      )
    },
    directories: {
      output: "dist",
      buildResources: "resources",
    },
    // Linux launchers are .desktop files, so this is the desktop file name,
    // not just the app id. For prod, app id "ai.opencode.desktop" becomes
    // "ai.opencode.desktop.desktop".
    // https://developer.gnome.org/documentation/guidelines/maintainer/integrating.html
    // https://www.electron.build/docs/linux/
    // Release builds take their version from OPENCODE_VERSION instead of rewriting package.json.
    extraMetadata: process.env.OPENCODE_VERSION
      ? { desktopName, version: process.env.OPENCODE_VERSION }
      : { desktopName },
    files: platformFiles,
    asarUnpack: ["**/node_modules/ffi-rs/**/*", `**/node_modules/@yuuang/ffi-rs-${binding}/**/*`],
    extraResources: qa
      ? [
          { from: path.join(qa, "resources"), to: ".", filter: ["**/*"] },
          { from: iconDir, to: "icons", filter: ["icon.ico", "icon.png", "dock.png"] },
        ]
      : [
          ...(channel === "dev"
            ? [
                {
                  from: "resources/",
                  to: "",
                  filter: ["opencode-cli", "opencode-cli.exe"],
                },
              ]
            : []),
          {
            from: iconDir,
            to: "icons",
            filter: ["icon.ico", "icon.png", "dock.png"],
          },
          {
            from: "resources/thape-config",
            to: "thape-config",
            filter: [
              "**/*",
              // Repository maintenance instructions must not become global session instructions.
              "!AGENTS.md",
              "!service.json",
              "!service-*.json",
              "!**/.git/**",
              "!tmp/**",
              "!opencode-thape.sublime-workspace",
              // Package managers leave absolute .bin shims; after copy they dangle and 7-Zip fails NSIS.
              "!**/node_modules/.bin{,/**/*}",
              "!node_modules/**/*.d.ts",
              "!node_modules/**/*.{js,cjs,mjs,css,ts,cts,mts}.map",
              "!node_modules/effect/src/**",
              "!node_modules/zod/src/**",
              "!node_modules/@opencode/plugin/node_modules/zod/src/**",
            ],
          },
          {
            from: "resources/thape-config/node_modules",
            to: "thape-config/node_modules",
            filter: [
              "**/*",
              "!**/.bin{,/**/*}",
              "!**/*.d.ts",
              "!**/*.{js,cjs,mjs,css,ts,cts,mts}.map",
              "!effect/src/**",
              "!zod/src/**",
              "!@opencode/plugin/node_modules/zod/src/**",
            ],
          },
          {
            from: "out/generated/app-update.yml",
            to: "app-update.yml",
          },
        ],
    // Electron stores cookies in plain text by default. The browser pane keeps sign-ins, so encrypt them with the OS
    // key store (Keychain, DPAPI, libsecret or kwallet). This is one-way: turning it off again loses every cookie.
    // https://www.electronjs.org/docs/latest/tutorial/fuses#cookieencryption
    // Flipping a fuse breaks the macOS signature. A build without a signing identity is not signed again, so re-sign it
    // ad hoc or Apple Silicon refuses to launch it. A signed build is signed again after the fuses anyway.
    electronFuses: {
      enableCookieEncryption: true,
      // Started as plain Node (ELECTRON_RUN_AS_NODE) or with an inspector, the signed binary would run any code under
      // the app's identity, which macOS lets read the app's Keychain key and so every cookie. Nothing runs the app as
      // Node: the CLI is its own executable. Beta keeps --inspect, as it keeps its on-request debugging port, for the
      // startup benchmark's Node timings (perf/startup.bench.ts).
      runAsNode: false,
      enableNodeCliInspectArguments: resolveChannel() === "beta",
      // NODE_OPTIONS stays: a packaged app already ignores every option but --http-parser and --max-http-header-size,
      // and turning the fuse off would also strip NODE_EXTRA_CA_CERTS from the environment the CLI and its terminals get.
      resetAdHocDarwinSignature: true,
    },
    afterPack: async (context) => {
      const arch = Arch[context.arch]

      // The --arm64 flag picks Electron while OPENCODE_TARGET picks the CLI and node-pty, so they can disagree.
      if (arch !== "x64" && arch !== "arm64") throw new Error(`Unsupported desktop architecture: ${arch}`)

      if (arch !== target.cpu) throw new Error(`Packaging ${arch} Electron with the ${target.target} CLI`)
      const resources = context.packager.getResourcesDir(context.appOutDir)
      await verifyPreviewBinding(resources, context.electronPlatformName, arch)

      // With an Icon Composer mac.icon, electron-builder bundles the ICNS that actool generates as the pre-macOS 26
      // fallback. That one tops out at 256px and draws a light ring around the squircle, so ship the channel's ICNS.
      if (context.electronPlatformName === "darwin") {
        await copyFile(path.join(packageDir, iconDir, "icon.icns"), path.join(resources, "icon.icns"))
        // Give the main executable its own LC_UUID instead of stock Electron's, which macOS Local Network privacy
        // would otherwise share with every app on the same Electron version (#65751). Signing runs after this hook.
        const app = context.packager.appInfo
        await setMachOUuid(
          path.join(context.appOutDir, `${app.productFilename}.app`, "Contents", "MacOS", app.productFilename),
          `${appId} ${app.version} ${arch}`,
        )
      }

      if (channel === "dev") {
        const cli = path.join(resources, context.electronPlatformName === "win32" ? "opencode-cli.exe" : "opencode-cli")
        const file = await stat(cli)

        if (!file.isFile() || file.size === 0) throw new Error(`Bundled CLI must be a non-empty file: ${cli}`)
        await NativeArch.verify(cli, arch)
      }

      if (context.electronPlatformName !== "win32") return

      const prebuilds = path.join(
        resources,
        "app.asar.unpacked/node_modules",
        nodePtyPackage(target.target),
        "prebuilds",
        `${target.os}-${target.cpu}`,
      )

      const addon = path.join(prebuilds, "conpty.node")

      if ((await stat(addon)).size === 0) throw new Error(`Bundled node-pty must be a non-empty file: ${addon}`)

      const entries = await readdir(prebuilds, { recursive: true, withFileTypes: true })

      await Promise.all(
        entries
          .filter((entry) => entry.isFile())
          .map(async (entry) => {
            const file = path.join(entry.parentPath, entry.name)

            if (await NativeArch.isNative(file)) await NativeArch.verify(file, arch)
          }),
      )
    },
    mac: {
      category: "public.app-category.developer-tools",
      icon: `${iconDir}/icon.icns`,
      extendInfo: {
        NSMicrophoneUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.microphoneUsage"],
        // Sites in the browser pane may ask for the camera; without this key macOS ends the app when it asks.
        NSCameraUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.cameraUsage"],
        // Without it the Local Network prompt shows macOS's generic text instead of what OpenCode uses it for (#65751).
        NSLocalNetworkUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.localNetworkUsage"],
        // The CLI server and its terminals run as children of the app, so macOS asks for their access to
        // these protected locations in the app's name. The prompt shows the description (#56479).
        NSDocumentsFolderUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.documentsFolderUsage"],
        NSDesktopFolderUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.desktopFolderUsage"],
        NSDownloadsFolderUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.downloadsFolderUsage"],
        NSNetworkVolumesUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.networkVolumesUsage"],
        NSRemovableVolumesUsageDescription: DESKTOP_NATIVE_ENGLISH["desktop.removableVolumesUsage"],
        NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac: true,
      },
      target: ["dir"],
    },
    protocols: {
      name: "OpenCode",
      schemes: ["opencode"],
    },
    win: {
      icon: `${iconDir}/icon.ico`,
      electronLanguages: ["en-US", "zh-CN"],
      files: [...platformFiles, ...windowsNativeExclusions, ...windowsArchitectureExclusions],
      target: ["nsis"],
      verifyUpdateCodeSignature: false,
    },
    nsis: {
      include: path.join(packageDir, "resources", "windows", "installer.nsh"),
      oneClick: true,
      perMachine: false,
      installerIcon: `${iconDir}/icon.ico`,
      installerHeaderIcon: `${iconDir}/icon.ico`,
    },
    linux: {
      icon: iconDir,
      category: "Development",
      executableName: linuxExecutableName(appId),
      // Derive the installed `.desktop` filename from `desktopName`
      // (`ai.opencode.desktop.desktop` for prod) instead of `executableName`,
      // so window association is unaffected by the executable rename above.
      syncDesktopName: true,
      desktop: {
        entry: {
          // Match the installed .desktop file and hicolor icon basename so
          // Linux shells can associate the running Electron window with its launcher.
          StartupWMClass: appId,
        },
      },
      target: ["AppImage", "deb", "rpm"],
    },
  }
}

export function getConfig() {
  const channel = resolveChannel()

  if (qa) {
    const appId = "ai.opencode.sigma.qa"

    return {
      ...getBase(appId, ""),
      appId,
      productName: "SigmaAgents QA",
      publish: null,
      protocols: [],
    } satisfies Configuration
  }

  const appId = APP_IDS[channel]
  const updateUrl = `https://cybros.thape.com.cn/system/opencode/desktop/${channel}`

  const base = {
    ...getBase(appId, updateUrl),
    // Request one range at a time so differential updates work with the update service.
    publish: { provider: "generic", url: updateUrl, channel: "latest", useMultipleRangeRequest: false },
  } satisfies Configuration

  switch (channel) {
    case "dev": {
      return {
        ...base,
        appId,
        productName: "SigmaAgents",
        deb: { fpm: [...previewCompressionFpm("deb"), metainfoFpm(appId)] },
        rpm: {
          packageName: "sigma-agents",
          fpm: [rpmNoBuildIdLinksFpm, ...previewCompressionFpm("rpm"), metainfoFpm(appId)],
        },
      }
    }

    case "beta": {
      return {
        ...base,
        appId,
        productName: "OpenCode Beta",
        protocols: { name: "OpenCode Beta", schemes: ["opencode"] },
        deb: { fpm: [...previewCompressionFpm("deb"), metainfoFpm(appId)] },
        rpm: {
          packageName: "opencode-beta",
          fpm: [rpmNoBuildIdLinksFpm, ...previewCompressionFpm("rpm"), metainfoFpm(appId)],
        },
      }
    }

    case "prod": {
      return {
        ...base,
        appId,
        productName: "OpenCode",
        protocols: { name: "OpenCode", schemes: ["opencode"] },
        // An Icon Composer package compiles to Assets.car, which macOS 26 and later draw the app icon from
        // (Dock, Finder, system dialogs and the system icon styles). Older macOS keeps using the ICNS.
        mac: { ...base.mac, icon: "resources/icons/icon.icon" },
        // The DMG volume icon would otherwise use the same actool-generated ICNS.
        dmg: { icon: "resources/icons/icon.icns" },
        deb: { fpm: [metainfoFpm(appId), legacyDesktopEntryFpm] },
        rpm: { packageName: "opencode", fpm: [rpmNoBuildIdLinksFpm, metainfoFpm(appId), legacyDesktopEntryFpm] },
      }
    }
  }
}

export default getConfig()

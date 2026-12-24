import { defineConfig, type RendererViteConfig } from "electron-vite"
import { loadConfigFromFile, mergeConfig, type ConfigEnv, type Plugin } from "vite"
import { desktopExtension } from "./script/extension"
import { resolve } from "node:path"
import { pickerPlugin } from "./script/picker"
import { getCurrentCli, nodePtyPackage } from "./script/utils"
import { sigmaVersion } from "./src/shared/sigma.mjs"

function resolveChannel() {
  const raw = process.env.OPENCODE_CHANNEL

  if (raw === "local" || raw === "dev" || raw === "beta" || raw === "prod") return raw

  if (raw === "latest") return "prod"

  return "dev"
}

const appPlugin = (await import("@opencode/app/vite")).default

// Every module the entry reaches through static imports lands in one chunk. Automatic splitting
// otherwise fragments the initial graph into ~50 files shared with lazy routes, and each file costs
// the renderer a main-thread request round trip through the main process before first paint.
// Rolldown hands every chunk-name call a fresh context, so the graph is walked once per output.
const initialGraph = new Set<string>()

const initialChunk: Plugin = {
  name: "opencode-desktop:initial-chunk",
  renderStart() {
    const entries = [...this.getModuleIds()].filter((id) => this.getModuleInfo(id)?.isEntry)
    initialGraph.clear()
    entries.forEach((id) => initialGraph.add(id))

    // A Set's iterator also visits members added while iterating, so this reaches every static import.
    for (const id of initialGraph) this.getModuleInfo(id)?.importedIds.forEach((imported) => initialGraph.add(imported))
  },
}

export async function createDesktopConfig({ command, mode }: ConfigEnv, root = process.env.OPENCODE_DESKTOP_EXTENSION) {
  const extension = desktopExtension(root)
  const channel = resolveChannel()
  const nodePtyPkg = nodePtyPackage()

  const managed =
    channel === "dev" &&
    extension?.main === resolve("../desktop-tab/src/main/index.ts") &&
    ["windows-x64", "darwin-arm64"].includes(getCurrentCli().target)

  const renderer = extension?.rendererConfig
    ? await loadConfigFromFile({ command, mode }, extension.rendererConfig)
    : undefined

  if (extension?.rendererConfig && !renderer) throw new Error("Failed to load desktop extension renderer config")

  return {
    main: {
      resolve: {
        dedupe: ["effect"],
        alias: { "#desktop-main-extension": extension?.main ?? resolve("src/main/extension.ts") },
      },
      define: {
        "import.meta.env.OPENCODE_SIGMA_MANAGED": JSON.stringify(managed),
        "import.meta.env.OPENCODE_DESKTOP_EXTENSION": JSON.stringify(!!extension),
        // Local renderer/server mode still uses the dev application identity and updater policy.
        "import.meta.env.OPENCODE_CHANNEL": JSON.stringify(channel === "local" ? "dev" : channel),
      },
      build: {
        minify: command === "build",
        rolldownOptions: {
          input: { index: "src/main/index.ts" },
          output: {
            format: "es",
            // DesktopPaths resolves resources from the main output directory,
            // including when the lazy desktop entry shares it with other chunks.
            chunkFileNames: "[name]-[hash].js",
          },
        },
        externalizeDeps: {
          // Bundle the Effect family together.
          exclude: [
            "@opencode/core",
            "@opencode/thape",
            "effect",
            "@effect/platform-node",
            "@effect/platform-node-shared",
            "drizzle-orm",
          ],
          include: [nodePtyPkg],
        },
      },
      plugins: [
        {
          name: "opencode:node-pty-narrower",
          enforce: "pre",
          resolveId(s) {
            if (s === "@lydell/node-pty") return nodePtyPkg

            return undefined
          },
        },
        {
          // Rolldown emits its own scoped createRequire runtime for CommonJS dependencies.
          // electron-vite's post-bundle regex shim injects a top-level `const require` that collides
          // with bundled ESM modules declaring their own `require` (such as @effect/platform-node).
          name: "opencode:disable-esm-shim",
          configResolved(config) {
            const shim = config.plugins.find((plugin) => plugin.name === "vite:esm-shim")

            if (shim) delete shim.renderChunk
          },
        },
      ],
    },
    preload: {
      resolve: { alias: { "#desktop-preload-extension": extension?.preload ?? resolve("src/preload/extension.ts") } },
      build: {
        minify: command === "build",
        // Electron's sandbox cannot require sibling chunks or external third-party dependencies.
        isolatedEntries: true,
        externalizeDeps: false,
        rolldownOptions: {
          input: {
            index: "src/preload/index.ts",
            ...extension?.preloads,
          },
          output: {
            format: "cjs",
            // The package is "type": "module". Under --no-sandbox Electron loads the preload
            // through Node's module loader, which treats a .js file as ESM and fails on
            // require("electron"). The sandboxed path ignores the extension.
            entryFileNames: "[name].cjs",
          },
        },
      },
    },
    renderer: mergeConfig(
      {
        resolve: {
          dedupe: ["solid-js"],
          alias: { "#desktop-renderer-extension": extension?.renderer ?? resolve("src/renderer/extension.ts") },
        },
        experimental: {
          bundledDev: true,
        },
        define: {
          "import.meta.env.OPENCODE_VERSION": JSON.stringify(process.env.OPENCODE_VERSION),
          "import.meta.env.OPENCODE_ABOUT_VERSION":
            managed && command === "build" ? JSON.stringify(sigmaVersion) : "undefined",
          "import.meta.env.VITE_OPENCODE_CHANNEL": JSON.stringify(channel),
          "import.meta.env.OPENCODE_TEST_ONBOARDING": JSON.stringify(
            command === "serve" && process.env.OPENCODE_TEST_ONBOARDING === "1",
          ),
        },
        // Additional entries need automatic splitting; one initial chunk would pull every agent into desktop startup.
        plugins: [pickerPlugin(), appPlugin, !renderer && initialChunk, extension?.assetsPlugin],
        publicDir: "../../../thape-web/app/public",
        root: "src/renderer",
        build: {
          minify: command === "build",
          sourcemap: true,
          rolldownOptions: {
            input: {
              main: "src/renderer/index.html",
            },
            output: renderer
              ? undefined
              : {
                  codeSplitting: {
                    groups: [{ name: (id) => (initialGraph.has(id) ? "app" : null), priority: 10 }],
                  },
                },
          },
        },
      } satisfies RendererViteConfig,
      renderer?.config ?? {},
    ),
  }
}

export default defineConfig(createDesktopConfig)

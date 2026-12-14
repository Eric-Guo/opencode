import type electron from "electron"
import type { Protocol, WebContents } from "electron"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { documentPolicyHeader, jsCallStacksDocumentPolicy } from "./headers"
import {
  createProtocolBurstState,
  isProtocolBurstSettled,
  transitionProtocolBurst,
  type ProtocolBurstCommand,
  type ProtocolBurstEvent,
} from "./protocol-machine"
import { rendererHost, rendererProtocol } from "./scheme"
import { cliAssets } from "./cli-assets"

const native = createRequire(import.meta.url)

const rendererOrigins = new Set<string>()

export function registerRendererOrigin(url?: string | false) {
  if (url && URL.canParse(url)) rendererOrigins.add(new URL(url).origin)
}

/** What a renderer protocol problem is about: the request, and the file or failure behind it. */
export type ProtocolDetails = {
  readonly url: string
  readonly file?: string
  readonly status?: number
  readonly statusText?: string
  readonly error?: Error | string
}

export type ProtocolReport = (level: "warning" | "error", message: string, data: ProtocolDetails) => void

// The entry module registers the handler the moment the first window exists, before logging is up,
// so problems go to the console until the logging layer installs a reporter.
let report: ProtocolReport = (level, message, data) => console[level === "error" ? "error" : "warn"](message, data)

export function setProtocolReporter(reporter: ProtocolReport) {
  report = reporter
}

// The entry module holds the main bundle back until the renderer's initial burst of asset requests
// has been answered, because this handler runs on the main thread and a 100 ms module evaluation
// would otherwise sit between the renderer and its HTML.
const burst = { state: createProtocolBurstState() }

/** The burst's cap and quiet-window timers; the machine says when each starts and stops. */
type BurstTimers = { cap?: ReturnType<typeof setTimeout>; quiet?: ReturnType<typeof setTimeout> }

const timers: BurstTimers = {}

const dispatch = (event: ProtocolBurstEvent) => {
  const next = transitionProtocolBurst(burst.state, event)
  burst.state = next.state
  next.commands.forEach(perform)
}

const perform = (command: ProtocolBurstCommand) => {
  switch (command.type) {
    case "start-cap-timer":
      clearTimeout(timers.cap)
      timers.cap = setTimeout(() => dispatch({ type: "cap.elapsed" }), command.delayMs)

      return
    case "start-quiet-timer":
      clearTimeout(timers.quiet)
      timers.quiet = setTimeout(() => dispatch({ type: "quiet.elapsed", attempt: command.attempt }), command.delayMs)

      return
    case "cancel-quiet-timer":
      clearTimeout(timers.quiet)
      timers.quiet = undefined

      return
    case "clear-timers":
      clearTimeout(timers.cap)
      clearTimeout(timers.quiet)
      timers.cap = undefined
      timers.quiet = undefined

      return
    case "resolve":
      return command.replies.forEach((reply) => reply())
  }
}

export function rendererAssetsServed(options: { quietMs: number; capMs: number }) {
  return new Promise<void>((reply) => dispatch({ type: "wait.requested", ...options, reply }))
}

/** The first window closed before the bundle loaded: the app quits, so nothing waits for its assets. */
export function cancelRendererAssetsServed() {
  dispatch({ type: "cancelled" })
}

export function registerRendererProtocol(rendererRoot: string, target?: Protocol) {
  // SAFETY: Desktop main loads Electron's real CommonJS export, which implements its declared API.
  const runtime = native("electron") as typeof electron
  const protocol = target ?? runtime.protocol

  if (protocol.isProtocolHandled(rendererProtocol)) return

  const assets = runtime.app.isPackaged
    ? cliAssets(path.join(rendererRoot, "../main"), process.resourcesPath)
    : undefined

  protocol.handle(rendererProtocol, async (request) => {
    if (isProtocolBurstSettled(burst.state)) return serve(request, rendererRoot, assets)
    dispatch({ type: "request.started" })

    try {
      return await serve(request, rendererRoot, assets)
    } finally {
      dispatch({ type: "request.finished" })
    }
  })
}

async function serve(request: Request, rendererRoot: string, assets: ReturnType<typeof cliAssets>) {
  const url = new URL(request.url)

  if (url.host !== rendererHost) {
    report("warning", "rejected host", { url: request.url })

    return new Response("Not found", { status: 404 })
  }

  const file = path.resolve(rendererRoot, `.${decodeURIComponent(url.pathname)}`)
  const rel = path.relative(rendererRoot, file)

  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    report("warning", "rejected path", { url: request.url, file })

    return new Response("Not found", { status: 404 })
  }

  try {
    const shared = assets?.(rel.replaceAll(path.sep, "/"), request)

    if (shared) return await shared

    const range = request.headers.get("range")

    // SAFETY: Desktop main loads Electron's real CommonJS export, which implements its declared API.
    const response = await (native("electron") as typeof electron).net.fetch(pathToFileURL(file).toString(), {
      headers: range ? { range } : undefined,
    })

    if (response.status >= 400) {
      report("error", "fetch failed", {
        url: request.url,
        file,
        status: response.status,
        statusText: response.statusText,
      })
    }

    return addDocumentPolicy(response, file)
  } catch (error) {
    report("error", "fetch error", { url: request.url, file, error: error instanceof Error ? error : String(error) })

    return new Response("Not found", { status: 404 })
  }
}

export function loadWebContents(
  contents: WebContents,
  html: string,
  options: { devURL?: string | false; devHtml?: string } = {},
) {
  const devURL = options.devURL === false ? undefined : (options.devURL ?? process.env.ELECTRON_RENDERER_URL)

  if (devURL) return contents.loadURL(new URL(options.devHtml ?? html, devURL).toString())

  return contents.loadURL(`${rendererProtocol}://${rendererHost}/${html}`)
}

export function isRendererUrl(value?: string, html = false) {
  if (!value || !URL.canParse(value)) return false
  const url = new URL(value)

  if (html && !url.pathname.endsWith(".html")) return false

  if (url.protocol === `${rendererProtocol}:` && url.host === rendererHost) return true

  if (rendererOrigins.has(url.origin)) return true
  const devUrl = process.env.ELECTRON_RENDERER_URL

  if (!devUrl || !URL.canParse(devUrl)) return false

  return url.origin === new URL(devUrl).origin
}

function addDocumentPolicy(response: Response, file: string) {
  if (!file.toLowerCase().endsWith(".html")) return response
  const headers = new Headers(response.headers)
  headers.set(documentPolicyHeader, jsCallStacksDocumentPolicy)

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

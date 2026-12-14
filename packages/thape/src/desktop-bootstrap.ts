import type { DesktopAPI } from "./desktop-contract.js"

type DesktopPage = EventTarget & {
  api?: DesktopAPI
  electron?: { getPathForFile(file: File): string }
}

/** Installs the desktop adapter in a page served with the host preload. */
export async function bootstrapDesktopApi(page: DesktopPage, options?: { fileApplications: true }) {
  if (!page.electron || page.api) return

  const port = Promise.withResolvers<MessagePort>()
  const handoff = new AbortController()
  const receive = (event: Event) => {
    if (!(event instanceof MessageEvent) || event.source !== page || event.data !== "desktop-rpc-port") return

    const received = event.ports[0]

    if (!received) return

    handoff.abort()
    port.resolve(received)
  }
  const stop = () => handoff.abort()

  // The preload can deliver the port while the Effect client chunk is loading.
  page.addEventListener("message", receive, { signal: handoff.signal })
  page.addEventListener("pagehide", stop, { once: true, signal: handoff.signal })

  let installed = false
  try {
    const { createDesktopApi } = await import("./desktop-renderer.js")

    if (page.api) return

    page.api = createDesktopApi(port.promise, page, options)
    installed = true
  } finally {
    if (!installed) {
      stop()
      void port.promise.then((unused) => unused.close())
    }
  }
}

import type { ServerOptions } from "../../src/options"

export function desktopServer(root: string, password: string): ServerOptions {
  return {
    hostname: "127.0.0.1",
    port: 0,
    password,
    database: { path: ":memory:" },
    models: { fetch: false },
    fetch: async () => new Response(null, { status: 404 }),
    fs: { filewatcher: false },
    config: { directory: root, project: false, content: "{}" },
  }
}

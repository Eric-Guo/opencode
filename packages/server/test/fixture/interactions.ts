import { Effect, Schedule } from "effect"

export const options = {
  app: { version: "test" },
  database: { path: ":memory:" },
  fs: { filewatcher: false },
  models: { fetch: false },
} as const

export interface RequestInput {
  readonly method?: string
  readonly body?: unknown
  readonly headers?: Record<string, string>
}

export interface InteractionResponse {
  readonly status: number
  readonly body: unknown
}

export type InteractionRequest = (path: string, input?: RequestInput) => Effect.Effect<InteractionResponse>

export const makeRequest = (handler: (request: Request) => Promise<Response>): InteractionRequest => {
  return (path, input = {}) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${path}`, {
          method: input.method ?? (input.body === undefined ? "GET" : "POST"),
          headers: { "content-type": "application/json", ...input.headers },
          body: input.body === undefined ? undefined : JSON.stringify(input.body),
        }),
      )
      const text = await response.text()
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : undefined }
    })
}

// Session rules apply in both Locations without waiting for agent plugin activation.
export const createSession = (request: InteractionRequest, directory: string) =>
  request("/api/session", {
    body: {
      location: { directory },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    },
  }).pipe(Effect.map((response) => (response.body as { data: { id: string } }).data.id))

export const untilEmpty = (request: InteractionRequest, path: string, headers: Record<string, string>) =>
  request(path, { headers }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("20 millis"),
      until: (response) =>
        Array.isArray((response.body as { data?: unknown[] } | undefined)?.data) &&
        (response.body as { data: unknown[] }).data.length === 0,
    }),
    Effect.timeout("1 second"),
    Effect.catch(() => request(path, { headers })),
  )

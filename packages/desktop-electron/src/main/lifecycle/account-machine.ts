export type State = { status: "open" } | { status: "signing"; pending: Promise<void> } | { status: "locked" }

type Event = { type: "begin"; pending: Promise<void> } | { type: "settled" } | { type: "retire" }

export function transition(state: State, event: Event): State {
  if (state.status === "locked") return state

  if (event.type === "retire") return { status: "locked" }

  if (event.type === "begin" && state.status === "open") return { status: "signing", pending: event.pending }

  if (event.type === "settled" && state.status === "signing") return { status: "open" }

  return state
}

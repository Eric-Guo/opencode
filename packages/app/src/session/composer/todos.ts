import { Option, Schema } from "effect"
import type { SessionMessageInfo } from "@opencode/client/promise"

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

export type Todo = {
  content: string
  status: TodoStatus
}

const decodeTodo = Schema.decodeUnknownOption(
  Schema.Struct({ content: Schema.String, status: Schema.optional(Schema.Unknown) }),
)

const isStatus = Schema.is(Schema.Literals(["pending", "in_progress", "completed", "cancelled"]))

// The experimental `todowrite` tool keeps no server state: the current list is the input of the latest completed call
// before the revert boundary.
export function sessionTodos(messages: readonly SessionMessageInfo[], boundary?: string): Todo[] {
  const end = boundary ? messages.findIndex((message) => message.id === boundary) : -1

  const input = messages
    .slice(0, end === -1 ? messages.length : end)
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .findLast((item) => item.type === "tool" && item.name === "todowrite" && item.state.status === "completed")

  const todos = input?.type === "tool" && input.state.status === "completed" ? input.state.input.todos : undefined

  if (!Array.isArray(todos)) return []

  return todos.flatMap((value): Todo[] => {
    const item = decodeTodo(value)

    if (Option.isNone(item) || !item.value.content) return []

    return [{ content: item.value.content, status: isStatus(item.value.status) ? item.value.status : "pending" }]
  })
}

/** The todo the agent is on: the one in progress, else the next pending one, else the last finished one. */
export function currentTodo(todos: readonly Todo[]) {
  return (
    todos.find((todo) => todo.status === "in_progress") ??
    todos.find((todo) => todo.status === "pending") ??
    todos.findLast((todo) => todo.status === "completed") ??
    todos[0]
  )
}

export const todoFinished = (todo: Todo) => todo.status === "completed" || todo.status === "cancelled"

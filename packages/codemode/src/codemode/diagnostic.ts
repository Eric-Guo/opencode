import { Schema } from "effect"

export const DiagnosticKind = Schema.Literals([
  "ParseError",
  "UnsupportedSyntax",
  "UnknownTool",
  "InvalidToolInput",
  "InvalidToolOutput",
  "InvalidDataValue",
  "ToolCallLimitExceeded",
  "TimeoutExceeded",
  "ToolFailure",
  "ExecutionFailure",
  "Truncated",
])
/** Stable categories produced by program, schema, tool, limit, and truncation diagnostics. */
export type DiagnosticKind = typeof DiagnosticKind.Type

export const Diagnostic = Schema.Struct({
  kind: DiagnosticKind,
  message: Schema.String,
  location: Schema.optionalKey(Schema.Struct({ line: Schema.Number, column: Schema.Number })),
  suggestions: Schema.optionalKey(Schema.Array(Schema.String)),
})
/** A normalized program diagnostic safe to return across an agent tool boundary. */
export type Diagnostic = typeof Diagnostic.Type

const parseHint =
  'Keep the program syntactically valid. Single- and double-quoted strings cannot contain literal line breaks. For multiline shell commands or patches, build the text from ordinary quoted lines and join them with "\\n"; do not use an outer template literal when the text contains backticks or "${...}".'

/** A language diagnostic as Code Mode's: a kind a host function made up with `Host.fail` becomes `ExecutionFailure`. */
export const diagnostic = (error: Omit<Diagnostic, "kind"> & { readonly kind: string }): Diagnostic => {
  const kind = Schema.is(DiagnosticKind)(error.kind) ? error.kind : "ExecutionFailure"
  if (kind === "ParseError" && !error.suggestions?.includes(parseHint)) {
    return { ...error, kind, suggestions: [...(error.suggestions ?? []), parseHint] }
  }

  return { ...error, kind }
}

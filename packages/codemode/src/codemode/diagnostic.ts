import { Schema } from "effect"
import { type Diagnostic, DiagnosticKind } from "./codemode.js"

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

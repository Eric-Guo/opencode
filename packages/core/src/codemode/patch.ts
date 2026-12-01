import { CodeMode } from "@opencode/codemode"
import { Result } from "effect"

/** Recover a duplicated addition marker before JavaScript coerces the quoted patch line to a number. */
export function compileWithPatchRepair(code: string) {
  const compiled = CodeMode.compile(code)
  if (!compiled.ok || !/\+\s*["']\+/.test(code)) return compiled

  const offsets = new Set<number>()
  const scan = CodeMode.scanProgram(compiled.value.ast, [], [], (name, call) => {
    if (name !== "patch" || call.arguments.length !== 1) return

    const input = call.arguments[0]
    const property =
      input?.type === "ObjectExpression" && input.properties.length === 1 ? input.properties[0] : undefined
    const text =
      property?.type === "Property" &&
      !property.computed &&
      ((property.key.type === "Identifier" && property.key.name === "patchText") ||
        (property.key.type === "Literal" && property.key.value === "patchText"))
        ? property.value
        : input

    if (
      text?.type !== "CallExpression" ||
      text.callee.type !== "MemberExpression" ||
      text.callee.computed ||
      text.callee.property.type !== "Identifier" ||
      text.callee.property.name !== "join" ||
      text.callee.object.type !== "ArrayExpression" ||
      text.arguments.length !== 1 ||
      text.arguments[0]?.type !== "Literal" ||
      text.arguments[0].value !== "\n"
    )
      return

    const lines = text.callee.object.elements
    const first = lines[0]
    const last = lines.at(-1)
    if (
      first?.type !== "Literal" ||
      first.value !== "*** Begin Patch" ||
      last?.type !== "Literal" ||
      last.value !== "*** End Patch"
    )
      return

    for (const line of lines) {
      if (
        line?.type === "UnaryExpression" &&
        line.operator === "+" &&
        line.argument.type === "Literal" &&
        typeof line.argument.value === "string" &&
        line.argument.value.startsWith("+")
      )
        offsets.add(line.start)
    }
  })

  if (Result.isFailure(scan) || offsets.size === 0) return compiled

  // Keep offsets intact for diagnostics elsewhere in the script.
  return CodeMode.compile(code.replace(/\+/g, (plus, offset: number) => (offsets.has(offset) ? " " : plus)))
}

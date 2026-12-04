import { Effect, flow, Option, Predicate, Schema, SchemaGetter } from "effect"
import type { SessionMessageUser } from "@opencode/client/promise"
import type { SessionUserComment } from "./actions"
import type { SessionUserPresentation } from "./timeline/session-timeline"

// Persisted selections from older clients include numeric strings and null coordinates.
const coordinate = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Finite, { decode: SchemaGetter.transform(Number), encode: SchemaGetter.passthrough() }),
)

const selection = Schema.Struct({
  startLine: coordinate,
  startChar: coordinate,
  endLine: coordinate,
  endChar: coordinate,
})

// A malformed optional field never hides an otherwise valid saved comment.
function optional<S extends Schema.ConstraintCodec<unknown, unknown>>(schema: S) {
  const field = Schema.optional(schema)

  return Schema.catchDecoding<typeof field>(() => Effect.succeed(Option.none()))(field)
}

const file = Schema.Struct({
  path: Schema.String,
  comment: Schema.String,
  selection: optional(selection),
  preview: optional(Schema.String),
  origin: optional(Schema.Literals(["review", "file"])),
})

export type PromptComment = typeof file.Type

const readFile = Schema.decodeUnknownOption(file)

const readMetadata = Schema.decodeUnknownOption(Schema.Struct({ opencodeComment: file }))

const readQuote = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("quote"),
    text: Schema.String,
    comment: optional(Schema.String),
    source: optional(Schema.Struct({ label: Schema.String, icon: Schema.String })),
  }),
)

const readNote = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("note"),
    label: Schema.String,
    icon: Schema.String,
    comment: Schema.String,
    title: optional(Schema.String),
    subtitle: optional(Schema.String),
  }),
)

const readBrowser = Schema.decodeUnknownOption(
  Schema.Struct({
    element: Schema.Struct({ selector: Schema.String, label: Schema.String }),
    comment: Schema.String,
  }),
)

const readReference = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, mime: Schema.String, path: Schema.String }),
)

const readPresentation = Schema.decodeUnknownOption(
  Schema.Struct({
    displayText: Schema.String,
    comments: Schema.Array(Schema.Unknown),
    attachments: optional(Schema.Array(Schema.Unknown)),
  }),
)

export const readCommentMetadata = flow(readMetadata, Option.getOrUndefined, (metadata) => metadata?.opencodeComment)

export const readPromptPresentation = flow(readPresentation, Option.getOrUndefined, (presentation) => {
  if (!presentation) return

  const references = presentation.attachments?.flatMap((item) => Option.toArray(readReference(item)))

  return {
    displayText: presentation.displayText,
    comments: presentation.comments.flatMap((value): SessionUserComment[] => {
      switch (Predicate.hasProperty(value, "type") ? value.type : undefined) {
        case "quote":
          return Option.toArray(readQuote(value))
        case "note":
          return Option.toArray(readNote(value))
        case "browser":
          // The saved label and comment survive after the tab that owned the element has closed.
          return Option.toArray(
            Option.map(readBrowser(value), (item) => ({
              type: "note" as const,
              label: item.element.label,
              icon: "select-element",
              comment: item.comment,
            })),
          )
        default:
          return Option.toArray(readFile(value))
      }
    }),
    ...(references && { references }),
  } satisfies SessionUserPresentation
})

export function parseCommentNote(text: string) {
  const match = text.match(
    /^The user made the following comment regarding (this file|line (\d+)|lines (\d+) through (\d+)) of (.+?): ([\s\S]+)$/,
  )

  if (!match) return
  const start = match[2] ? Number(match[2]) : match[3] ? Number(match[3]) : undefined
  const end = match[2] ? Number(match[2]) : match[4] ? Number(match[4]) : undefined

  return {
    path: match[5],
    selection:
      start !== undefined && end !== undefined
        ? {
            startLine: start,
            startChar: 0,
            endLine: end,
            endChar: 0,
          }
        : undefined,
    comment: match[6],
  } satisfies PromptComment
}

export function readTimelineUserPresentation(message: Pick<SessionMessageUser, "metadata" | "text">) {
  const presentation = readPromptPresentation(message.metadata)

  if (presentation) return presentation

  const comment = parseCommentNote(message.text)

  return comment ? { comments: [comment] } : undefined
}

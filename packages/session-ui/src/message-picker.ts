import type { JsonValue, SessionMessageUser } from "@opencode/client/promise"
import { getFilename } from "@opencode/util/path"
import { Predicate } from "effect"
import { attached } from "./components/message-file"
import type { SessionUserPresentation } from "./timeline/session-timeline-row"

export type MessagePickerRow = { id: string; label: string }

type JumpRow = { id: string; fields: readonly string[] }

export type MessagePickerInput = {
  message: SessionMessageUser
  presentation?: SessionUserPresentation
}

export function messagePickerLabel(
  message: SessionMessageUser,
  displayText: JsonValue | undefined,
  unnamedAttachment: string,
) {
  const text = Predicate.isString(displayText) ? displayText : message.text

  return text.trim() || message.files?.map((file) => file.name || unnamedAttachment).join(", ") || message.id
}

export function forkMessageRows(messages: readonly MessagePickerInput[], unnamedAttachment: string) {
  return messages.toReversed().map(
    ({ message, presentation }): MessagePickerRow => ({
      id: message.id,
      label: messagePickerLabel(message, presentation?.displayText, unnamedAttachment),
    }),
  )
}

export function matchingForkRows(rows: readonly MessagePickerRow[], query: string) {
  const search = query.trim().toLowerCase()

  return rows.filter(({ label }) => label.toLowerCase().includes(search))
}

export function jumpMessageRows(messages: readonly MessagePickerInput[], unnamedAttachment: string) {
  return messages.toReversed().map(({ message, presentation }): JumpRow => {
    // Jump uses explicit display text even when the rest of the card metadata is incomplete.
    const label = messagePickerLabel(message, message.metadata?.displayText, unnamedAttachment)

    return { id: message.id, fields: jumpSearchFields(label, message.files, presentation, unnamedAttachment) }
  })
}

export function matchingJumpRows(rows: readonly JumpRow[], query: string) {
  const search = query.trim().toLowerCase().replace(/\s+/g, " ")

  return rows.flatMap(({ id, fields }) => {
    const label = matchingJumpSnippet(fields, search)

    return label === undefined ? [] : [{ id, label }]
  })
}

// The first field is the empty-query preview. Each card supplies its own search excerpt.
function jumpSearchFields(
  label: string,
  files: SessionMessageUser["files"],
  presentation: SessionUserPresentation | undefined,
  unnamedAttachment: string,
) {
  const fields = [label, ...(presentation?.references ?? []).map((file) => file.name)]
  const attachments = (files ?? []).flatMap((file) => (attached(file) ? [file.name || unnamedAttachment] : []))

  const cards = (presentation?.comments ?? []).flatMap((card) => {
    if (card.type === "quote") return [card.text, card.comment ?? "", card.source?.label ?? ""]

    if (card.type === "note")
      return [
        card.comment.trim() ? card.comment : card.title?.trim() || card.label,
        card.subtitle?.trim() || card.label,
      ]

    return [card.comment, getFilename(card.path)]
  })

  return [...fields, ...attachments, ...cards].flatMap((text) => (text ? [text.replace(/\s+/g, " ").trim()] : []))
}

function matchingJumpSnippet(fields: readonly string[], search: string) {
  for (const text of fields) {
    const match = text.toLowerCase().indexOf(search)

    if (match < 0) continue

    const prefix = Math.max(0, match - 16)
    const space = text.indexOf(" ", prefix)
    const start = prefix && space >= prefix && space < match ? space + 1 : prefix
    const end = Math.max(start + 90, match + search.length + 16)

    return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "")
  }
}

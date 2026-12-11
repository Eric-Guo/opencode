import { expect, test } from "bun:test"
import type { SessionMessageUser } from "@opencode/client/promise"
import {
  forkMessageRows,
  jumpMessageRows,
  matchingForkRows,
  matchingJumpRows,
  messagePickerLabel,
  type MessagePickerInput,
} from "./message-picker"

function prompt(id: string, text: string): SessionMessageUser {
  return { type: "user", id, text, time: { created: 1 } }
}

test("Jump uses explicit display text when presentation is incomplete, while Fork falls back to the prompt", () => {
  const messages: MessagePickerInput[] = [
    { message: { ...prompt("old", "Private draft"), metadata: { displayText: "Public   preview" } } },
    {
      message: { ...prompt("new", "Model text"), metadata: { displayText: "Review", comments: [] } },
      presentation: { displayText: "Review" },
    },
  ]

  const jump = jumpMessageRows(messages, "Attachment")
  const fork = forkMessageRows(messages, "Attachment")

  expect(matchingJumpRows(jump, "")).toEqual([
    { id: "new", label: "Review" },
    { id: "old", label: "Public preview" },
  ])
  expect(matchingJumpRows(jump, "Private")).toEqual([])
  expect(matchingForkRows(fork, "PRIVATE draft")).toEqual([{ id: "old", label: "Private draft" }])
})

test("previews fall back to attachment names or the ID and Fork matches literal internal whitespace", () => {
  const files = {
    ...prompt("files", " "),
    files: [
      { name: "my  file.txt", mime: "text/plain", source: { type: "inline" }, data: "" },
      { name: "", mime: "text/plain", source: { type: "inline" }, data: "" },
    ],
  } satisfies SessionMessageUser

  const messages = [{ message: prompt("empty", "") }, { message: files }]
  const fork = forkMessageRows(messages, "附件")
  const jump = jumpMessageRows(messages, "附件")

  expect(matchingForkRows(fork, "")).toEqual([
    { id: "files", label: "my  file.txt, 附件" },
    { id: "empty", label: "empty" },
  ])
  expect(matchingForkRows(fork, "my file")).toEqual([])
  expect(matchingJumpRows(jump, " ")).toEqual([
    { id: "files", label: "my file.txt, 附件" },
    { id: "empty", label: "empty" },
  ])
  expect(messagePickerLabel(files, "", "附件")).toBe("my  file.txt, 附件")
  expect(messages.map(({ message }) => message.id)).toEqual(["empty", "files"])
})

test("Jump searches attachment and card excerpts and returns the first match per prompt", () => {
  const messages: MessagePickerInput[] = [
    {
      message: {
        ...prompt("review", "Model input"),
        metadata: { displayText: "Review" },
        files: [{ name: "draft.txt", mime: "text/plain", source: { type: "inline" }, data: "" }],
      },
      presentation: {
        displayText: "Review",
        references: [{ name: "report.csv", path: "/workspace/report.csv", mime: "text/csv" }],
        comments: [
          { type: "quote", text: "Intro ".repeat(20) + "Check\nthe total", comment: "Check the subtotal" },
          { path: "src/version.ts", comment: "Keep the version" },
        ],
      },
    },
  ]

  const jump = jumpMessageRows(messages, "Attachment")
  const fork = forkMessageRows(messages, "Attachment")

  expect(matchingJumpRows(jump, " CHECK    the ")).toEqual([{ id: "review", label: "…Intro Intro Check the total" }])

  for (const label of ["report.csv", "draft.txt", "version.ts", "Keep the version"]) {
    expect(matchingJumpRows(jump, label)).toEqual([{ id: "review", label }])
  }

  expect(matchingForkRows(fork, " REVIEW ")).toEqual([{ id: "review", label: "Review" }])
  expect(matchingForkRows(fork, "Check the total")).toEqual([])
})

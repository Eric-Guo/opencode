import { expect, test } from "bun:test"
import { transition } from "./account-machine"

test("the first retirement owns the outcome while a pending credential write drains", () => {
  const pending = Promise.resolve()
  const signing = transition({ status: "open" }, { type: "begin", pending })
  expect(transition(signing, { type: "begin", pending })).toBe(signing)
  expect(transition(signing, { type: "settled" })).toEqual({ status: "open" })
  const locked = transition(signing, { type: "retire" })
  expect(locked).toEqual({ status: "locked" })

  for (const event of [{ type: "begin", pending }, { type: "settled" }, { type: "retire" }] as const)
    expect(transition(locked, event)).toBe(locked)
})

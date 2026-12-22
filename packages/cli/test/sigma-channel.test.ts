import { expect, test } from "bun:test"
import { sigmaRestrictions } from "../src/sigma-channel"

test.each([
  { hidden: [], meeting: true, expected: [] },
  { hidden: ["unrelated", "7777", "build"], meeting: true, expected: ["7777", "build"] },
  { hidden: ["plm-meeting", "cybros-bi"], meeting: false, expected: ["plm-meeting", "cybros-bi"] },
])("the private verifier reports Meeting access with $hidden hidden", ({ hidden, meeting, expected }) => {
  expect(sigmaRestrictions(hidden)).toEqual({ meeting, hidden: [...expected] })
})

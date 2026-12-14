import { afterEach, expect, jest, test } from "bun:test"
import { createAnimatedPresence } from "@opencode/ui/motion/presence"
import { createRoot, createSignal } from "solid-js"

afterEach(() => jest.useRealTimers())

test.each([
  ["deadline", "hidden", "queue"],
  ["reappear", "present", "steer"],
  ["identity", "hidden", undefined],
  ["element", "hidden", "queue"],
  ["dispose", "hidden", "queue"],
] as const)(
  "compact animated presence settles a missing CSS end event: %s",
  (scenario, finalState, finalValue) => {
    jest.useFakeTimers()

    const element = document.createElement("button")
    document.body.append(element)

    const view = createRoot((dispose) => {
      const [value, setValue] = createSignal<string | undefined>("queue")
      const [identity, setIdentity] = createSignal("first")
      const [ref, setRef] = createSignal<HTMLElement | null>(element)

      return { dispose, setValue, setIdentity, setRef, presence: createAnimatedPresence(value, ref, identity) }
    })

    try {
      expect(view.presence.animate()).toBe(false)
      element.style.animationName = "exit"
      element.style.animationDuration = "150ms"
      view.setValue(undefined)
      expect(view.presence.show()).toBe(false)
      expect(view.presence.value()).toBe("queue")
      expect(view.presence.state()).toBe("hiding")

      if (scenario === "reappear") view.setValue("steer")

      if (scenario === "identity") view.setIdentity("second")

      if (scenario === "element") view.setRef(null)

      if (scenario === "dispose") view.dispose()

      jest.advanceTimersByTime(199)
      expect(view.presence.state()).toBe(scenario === "deadline" ? "hiding" : finalState)
      jest.advanceTimersByTime(1)
      expect(view.presence.state()).toBe(finalState)
      expect(view.presence.value()).toBe(finalValue)
    } finally {
      view.dispose()
      element.remove()
    }
  },
)

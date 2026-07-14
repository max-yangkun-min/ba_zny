import { describe, expect, it } from "vitest"
import { calculateAnchoredScrollTop, normalizeScrollEntryKey } from "../../src/react/components/chat/scroll-anchor"

describe("message list scroll anchors", () => {
  it("preserves full turn ids instead of splitting on ':'", () => {
    expect(normalizeScrollEntryKey("724a8a84")).toBe("724a8a84")
    expect(normalizeScrollEntryKey("8581d1b9")).toBe("8581d1b9")
    expect(normalizeScrollEntryKey("turn:root:8:62219efbed6048119b4636373e1ca430")).toBe(
      "turn:root:8:62219efbed6048119b4636373e1ca430",
    )
  })

  it("calculates scrollTop for the selected user message anchor", () => {
    expect(
      calculateAnchoredScrollTop({
        scrollTop: 320,
        containerTop: 100,
        targetTop: 520,
      }),
    ).toBe(716)
  })

  it("does not produce negative scroll positions for early messages", () => {
    expect(
      calculateAnchoredScrollTop({
        scrollTop: 0,
        containerTop: 120,
        targetTop: 130,
      }),
    ).toBe(0)
  })
})

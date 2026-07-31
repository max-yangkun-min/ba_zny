import { describe, expect, it } from "vitest"
import { shouldShowReasoningLevel } from "./reasoning-levels"

describe("shouldShowReasoningLevel", () => {
  it("hides the off level from the input status area", () => {
    expect(shouldShowReasoningLevel("off")).toBe(false)
  })

  it("shows an enabled reasoning level", () => {
    expect(shouldShowReasoningLevel("medium")).toBe(true)
  })
})

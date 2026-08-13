import { describe, expect, it } from "vitest"

import { canSelectPageElements } from "./AppDevPreviewPanel"

describe("canSelectPageElements", () => {
  it("only enables selection after the direct preview bridge is ready", () => {
    expect(canSelectPageElements(false)).toBe(false)
    expect(canSelectPageElements(true)).toBe(true)
  })
})

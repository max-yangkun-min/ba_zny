import { describe, expect, it } from "vitest"

import {
  scrollFilePreviewToBottom,
  shouldScrollFilePreview,
} from "../src/pages/file-preview-scroll"

describe("scrollFilePreviewToBottom", () => {
  it("keeps the latest streamed file content visible", () => {
    const scroller = { scrollHeight: 960, scrollTop: 0 }

    scrollFilePreviewToBottom(scroller)

    expect(scroller.scrollTop).toBe(960)
  })

  it("scrolls only when the active file or its displayed content changes", () => {
    const current = { path: "report.md", content: "latest content", mode: "writing" as const }

    expect(shouldScrollFilePreview(current, current)).toBe(false)
    expect(
      shouldScrollFilePreview(current, { ...current, content: "latest content\nnext line" }),
    ).toBe(true)
    expect(shouldScrollFilePreview(current, { ...current, path: "summary.md" })).toBe(true)
    expect(shouldScrollFilePreview(current, { ...current, mode: "done" })).toBe(true)
  })
})

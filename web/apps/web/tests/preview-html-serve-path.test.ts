import type { PreviewTarget } from "../src/agent/stores/ui-store"
import { getHtmlServePath } from "../src/components/preview/PreviewPanel"
import { describe, expect, it } from "vitest"

function htmlTarget(overrides: Partial<PreviewTarget> = {}): PreviewTarget {
  return {
    type: "html",
    content: "<!doctype html><title>Preview</title>",
    title: "index.html",
    ...overrides,
  }
}

describe("HTML preview serve path", () => {
  it("does not treat an internal artifact key as a session file path", () => {
    const target = htmlTarget({
      key: "agent-board-project:42:index.html",
    })

    expect(getHtmlServePath(target)).toBeUndefined()
  })

  it("uses an explicit session file path", () => {
    const target = htmlTarget({
      key: "index.html",
      servePath: "index.html",
    })

    expect(getHtmlServePath(target)).toBe("index.html")
  })
})

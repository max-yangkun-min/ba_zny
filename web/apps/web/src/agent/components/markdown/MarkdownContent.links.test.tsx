// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MarkdownContent } from "./MarkdownContent"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(markdown: string) {
  act(() => root.render(<MarkdownContent>{markdown}</MarkdownContent>))
}

describe("MarkdownContent links", () => {
  it("renders safe links for direct opening in a new tab without a dialog", () => {
    render("[查看网站](https://example.com/path)")

    const link = container.querySelector("a")
    expect(link?.href).toBe("https://example.com/path")
    expect(link?.target).toBe("_blank")
    expect(link?.rel).toContain("noreferrer")
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it("keeps unsafe protocols from becoming clickable links", () => {
    render("[危险链接](javascript:alert(1))")

    expect(container.querySelector("a")).toBeNull()
    expect(container.textContent).toContain("危险链接")
  })
})

// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as Tooltip from "@radix-ui/react-tooltip"

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver
})
import { FileTagList } from "./FileTree"

let container: HTMLDivElement
let root: Root

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

function render(tags: string[]) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root.render(
      <Tooltip.Provider delayDuration={200}>
        <FileTagList tags={tags} />
      </Tooltip.Provider>,
    ),
  )
}

describe("FileTagList", () => {
  it("keeps tags out of the row layout while exposing their full text", () => {
    render(["翻译", "deepseek-harness-skills-中文"])

    const trigger = container.querySelector('button[aria-label^="文件标签"]')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toBe("")
    expect(trigger?.getAttribute("aria-label")).toBe("文件标签：翻译, deepseek-harness-skills-中文")
    expect(container.querySelector(".rounded-full")).toBeNull()
  })

  it("shows the tag text when the keyboard-focusable trigger receives focus", async () => {
    render(["翻译"])
    const trigger = container.querySelector<HTMLElement>('button[aria-label^="文件标签"]')
    expect(trigger).not.toBeNull()

    await act(async () => {
      trigger?.focus()
      await new Promise((resolve) => setTimeout(resolve, 220))
    })

    expect(document.body.textContent).toContain("翻译")
  })

  it("opens the tooltip when tapped on a touch-capable button", () => {
    render(["翻译"])
    const trigger = container.querySelector<HTMLElement>('button[aria-label^="文件标签"]')
    expect(trigger).not.toBeNull()

    act(() => trigger?.click())

    expect(document.body.textContent).toContain("翻译")
  })
})

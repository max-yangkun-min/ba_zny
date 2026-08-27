// @vitest-environment jsdom

import { act } from "react"
import type { ReactNode } from "react"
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
import { FileTagTooltip } from "./FileTree"

let container: HTMLDivElement
let root: Root

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

function render(tags: string[], child: ReactNode = <button data-testid="file-row" type="button" />) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root.render(
        <Tooltip.Provider delayDuration={0}>
        <FileTagTooltip tags={tags}>{child}</FileTagTooltip>
      </Tooltip.Provider>,
    ),
  )
}

describe("FileTagTooltip", () => {
  it("uses the whole file row as the tooltip trigger, without a tag-only button", async () => {
    vi.useFakeTimers()
    render(["翻译", "deepseek-harness-skills-中文"])

    const row = container.querySelector('[data-testid="file-row"]')
    expect(row).not.toBeNull()
    expect(container.querySelector('button[aria-label^="文件标签"]')).toBeNull()

    try {
      act(() => {
        row?.dispatchEvent(new Event("pointermove", { bubbles: true }))
        vi.runAllTimers()
      })
      expect(document.body.textContent).toContain("翻译, deepseek-harness-skills-中文")
    } finally {
      vi.useRealTimers()
    }
  })

  it("shows the tag text when the keyboard-focusable trigger receives focus", async () => {
    render(["翻译"])
    const trigger = container.querySelector<HTMLElement>('[data-testid="file-row"]')
    expect(trigger).not.toBeNull()

    await act(async () => {
      trigger?.focus()
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain("翻译")
  })

  it("keeps inline action buttons independently clickable", () => {
    const onAction = vi.fn()
    render(
      ["翻译"],
      <div data-testid="file-row">
        <button type="button" title="下载文件" onClick={onAction}>
          下载
        </button>
      </div>,
    )

    const action = container.querySelector<HTMLButtonElement>('button[title="下载文件"]')
    action?.click()
    expect(onAction).toHaveBeenCalledOnce()
    expect(action?.getAttribute("title")).toBe("下载文件")
  })

  it("keeps the tooltip open through the touch tap click", async () => {
    render(["翻译"])
    const trigger = container.querySelector<HTMLElement>('[data-testid="file-row"]')
    expect(trigger).not.toBeNull()

    const event = new Event("pointerdown", { bubbles: true })
    Object.defineProperty(event, "pointerType", { value: "touch" })
    await act(async () => {
      trigger?.dispatchEvent(event)
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    expect(document.body.textContent).toContain("翻译")
  })
})

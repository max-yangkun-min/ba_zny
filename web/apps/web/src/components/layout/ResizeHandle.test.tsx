// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

async function freshModule() {
  vi.resetModules()
  return await import("./ResizeHandle")
}

vi.mock("@blade-hq/ui/composites/resizable", () => ({
  ResizableSeparator: ({ onDraggingChange }: { onDraggingChange?: (dragging: boolean) => void }) => {
    latestOnDraggingChange = onDraggingChange
    return null
  },
}))

let latestOnDraggingChange: ((dragging: boolean) => void) | undefined

const isActive = () => document.documentElement.hasAttribute("data-panel-resize-active")

afterEach(() => {
  document.documentElement.removeAttribute("data-panel-resize-active")
})

it("setPanelResizeDragging 按计数开关属性：多把手并发时先松开的不摘掉别人的保护，多余的 false 不会拖成负数", async () => {
  const { setPanelResizeDragging } = await freshModule()

  setPanelResizeDragging(true)
  setPanelResizeDragging(true)
  setPanelResizeDragging(false)
  expect(isActive()).toBe(true)
  setPanelResizeDragging(false)
  expect(isActive()).toBe(false)

  setPanelResizeDragging(false)
  setPanelResizeDragging(true)
  expect(isActive()).toBe(true)
})

describe("PanelSeparator：拖拽状态接入全站遮罩并通知调用方", () => {
  it("开始拖拽打开遮罩、结束时摘掉，并把状态转给调用方 onDragging", async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const { PanelSeparator } = await freshModule()
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    const calls: boolean[] = []
    act(() => {
      root.render(<PanelSeparator onDragging={(dragging) => calls.push(dragging)} />)
    })
    act(() => latestOnDraggingChange?.(true))
    expect(isActive()).toBe(true)
    act(() => latestOnDraggingChange?.(false))
    expect(isActive()).toBe(false)
    expect(calls).toEqual([true, false])
    act(() => root.unmount())
    container.remove()
  })
})

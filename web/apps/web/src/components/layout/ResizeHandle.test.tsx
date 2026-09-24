// @vitest-environment jsdom
//
// 只测 ResizeHandle.tsx 里全站拖拽遮罩的计数/属性切换逻辑；真实拖拽涉及 jsdom
// 覆盖不了的指针几何计算，在 130.55 真实部署上手动验证。

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

// activeDragCount 是模块级变量，每个用例重新 import 拿一份干净状态。
async function freshModule() {
  vi.resetModules()
  return await import("./ResizeHandle")
}

// 真实的 ResizableSeparator 要在分栏组里、按 data-separator 的变化才会回调拖拽状态，
// 这里换成只把 onDraggingChange 交给测试手动调用的桩。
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

  setPanelResizeDragging(true) // A 按下
  setPanelResizeDragging(true) // B 按下
  setPanelResizeDragging(false) // A 松开
  expect(isActive()).toBe(true)
  setPanelResizeDragging(false) // B 松开
  expect(isActive()).toBe(false)

  setPanelResizeDragging(false) // 多余的 false
  setPanelResizeDragging(true) // 没兜住负数的话这次 true 会被抵消掉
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

// 手写 pointer 事件的把手不经过 PanelSeparator，得自己成对调用 setPanelResizeDragging
// 才会接入全站拖拽遮罩——漏掉不会报错，只会在拖到 iframe 上松手/划过悬浮热区时
// 静默出问题（Codex review 两次扫出遗漏）。用源码扫描把这条约定钉住：凡是自己
// 挂 pointermove 监听或用 resize-line-edge 的文件，都必须引用 setPanelResizeDragging。
it("所有手写 resize 把手都接入了全站拖拽遮罩", async () => {
  const { readdirSync, readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const srcRoot = join(__dirname, "..", "..")
  const offenders: string[] = []
  for (const entry of readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".tsx") || entry.name.endsWith(".test.tsx")) continue
    const file = join(entry.parentPath, entry.name)
    if (file.endsWith("ResizeHandle.tsx")) continue
    const text = readFileSync(file, "utf-8")
    const isHandwrittenHandle = text.includes('addEventListener("pointermove"') || text.includes("resize-line-edge")
    if (isHandwrittenHandle && !text.includes("setPanelResizeDragging")) offenders.push(file.slice(srcRoot.length + 1))
  }
  expect(offenders).toEqual([])
})

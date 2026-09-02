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

// 真实的 PanelResizeHandle 需要 PanelGroupContext 和真实指针几何才会触发
// onDragging，这里换成只暴露 onDragging 给测试手动调用的桩。
vi.mock("react-resizable-panels", () => ({
  PanelResizeHandle: ({ onDragging }: { onDragging?: (isDragging: boolean) => void }) => {
    latestOnDragging = onDragging
    return null
  },
}))

let latestOnDragging: ((isDragging: boolean) => void) | undefined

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

describe("ResizeHandle：库不补发 onDragging(false) 的场景要兜底释放", () => {
  let container: HTMLDivElement
  let root: Root

  function mount() {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  }

  function unmount() {
    act(() => root.unmount())
    container.remove()
  }

  it("拖拽中 disabled 切成 true：释放计数并通知调用方 onDragging(false)", async () => {
    const { ResizeHandle } = await freshModule()
    const calls: boolean[] = []
    mount()
    act(() => {
      root.render(<ResizeHandle disabled={false} onDragging={(v) => calls.push(v)} />)
    })
    act(() => latestOnDragging?.(true))
    expect(isActive()).toBe(true)

    // 面板拖到 collapsedSize 后调用方立刻禁用把手，库不会送达配对的 false。
    act(() => {
      root.render(<ResizeHandle disabled={true} onDragging={(v) => calls.push(v)} />)
    })
    expect(isActive()).toBe(false)
    expect(calls).toEqual([true, false])
    unmount()
  })

  it("拖拽中整体卸载：释放计数并通知调用方 onDragging(false)", async () => {
    const { ResizeHandle } = await freshModule()
    const calls: boolean[] = []
    mount()
    act(() => {
      root.render(<ResizeHandle disabled={false} onDragging={(v) => calls.push(v)} />)
    })
    act(() => latestOnDragging?.(true))
    expect(isActive()).toBe(true)

    unmount()
    expect(isActive()).toBe(false)
    expect(calls).toEqual([true, false])
  })

  it("库正常送达 false 之后再 disabled，不会重复减计数", async () => {
    const { ResizeHandle, setPanelResizeDragging } = await freshModule()
    mount()
    act(() => {
      root.render(<ResizeHandle disabled={false} />)
    })
    act(() => latestOnDragging?.(true))
    act(() => latestOnDragging?.(false))
    setPanelResizeDragging(true) // 另一个把手还在拖
    act(() => {
      root.render(<ResizeHandle disabled={true} />)
    })
    // 本实例已经松开过，禁用不该再减一次把别人的保护摘掉。
    expect(isActive()).toBe(true)
    unmount()
  })
})

// 手写 pointer 事件的把手不经过 ResizeHandle，得自己成对调用 setPanelResizeDragging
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

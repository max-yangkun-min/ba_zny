// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  // 预览组件间接拉到 ui-store 的系统主题监听，jsdom 默认没有 matchMedia；
  // 这段要在任何 import 解析之前跑。
  if (typeof window !== "undefined" && !window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    })
  }
})

vi.mock("@/components/preview/MonacoCodeView", () => ({
  MonacoCodeView: ({ filePath }: { filePath: string }) => <p>MONACO:{filePath}</p>,
}))

const uiState = vi.hoisted(() => ({
  open: false,
  artifacts: [] as Array<Record<string, unknown>>,
  activeIndex: 0,
}))
const setOpen = vi.hoisted(() => vi.fn())

vi.mock("@/agent", () => ({
  useUiStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      mobilePreviewOpen: uiState.open,
      setMobilePreviewOpen: setOpen,
      artifacts: uiState.artifacts,
      activeArtifactIndex: uiState.activeIndex,
    }),
  useSessionStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ activeSessionId: "session-1" }),
}))

const { MobileFilePreview } = await import("./MobileFilePreview")

let container: HTMLDivElement
let root: Root

function render() {
  act(() => {
    root.render(<MobileFilePreview />)
  })
}

async function flushLazy() {
  await act(async () => {})
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  uiState.open = false
  uiState.artifacts = [{ type: "file", content: "print(1)", title: "a.py", key: "a.py" }]
  uiState.activeIndex = 0
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("移动端文件预览的按需加载", () => {
  it("面板关闭时什么都不渲染", () => {
    render()
    expect(document.body.textContent).toBe("")
  })

  it("打开代码文件时先给局部等待，模块就绪后落到正确的文件上", async () => {
    uiState.open = true
    render()
    expect(document.body.textContent).toContain("正在加载预览")

    await flushLazy()

    expect(document.body.textContent).toContain("MONACO:a.py")
    expect(document.body.textContent).not.toContain("正在加载预览")
    expect(document.body.querySelector("button[aria-label='关闭']")).not.toBeNull()
  })

  it("关闭再打开仍然渲染同一个文件", async () => {
    uiState.open = true
    render()
    await flushLazy()
    expect(document.body.textContent).toContain("MONACO:a.py")

    act(() => {
      uiState.open = false
      render()
    })
    expect(document.body.textContent).toBe("")

    act(() => {
      uiState.open = true
      render()
    })
    expect(document.body.textContent).toContain("MONACO:a.py")
  })
})

// @vitest-environment jsdom

import { act, lazy, type ReactElement, Suspense } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { HomePageLoadingBoundary } from "./HomePageRoute"

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  document.body.replaceChildren()
})

describe("HomePageLoadingBoundary", () => {
  it("首页模块加载时由路由内骨架接管，不冒泡到应用级 fallback", async () => {
    let resolveHome: () => void = () => undefined
    const homeModule = new Promise<{ default: () => ReactElement }>((resolve) => {
      resolveHome = () => resolve({ default: () => <p>新对话首页</p> })
    })
    const LazyHome = lazy(() => homeModule)
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    act(() => {
      root.render(
        <Suspense fallback={<p>应用加载中</p>}>
          <HomePageLoadingBoundary>
            <LazyHome />
          </HomePageLoadingBoundary>
        </Suspense>,
      )
    })

    expect(container.querySelector('[aria-label="正在准备新对话"]')).not.toBeNull()
    expect(container.textContent).not.toContain("应用加载中")

    await act(async () => {
      resolveHome()
      await homeModule
    })
    expect(container.textContent).toBe("新对话首页")
    act(() => root.unmount())
  })
})

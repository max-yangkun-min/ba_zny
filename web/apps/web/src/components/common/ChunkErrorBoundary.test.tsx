// @vitest-environment jsdom

import { type ReactNode, act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const reloadSpy = vi.hoisted(() => vi.fn(() => true))
vi.mock("@/lib/stale-chunk-reload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stale-chunk-reload")>()
  return { ...actual, reloadForStaleChunk: reloadSpy }
})

const { ChunkErrorBoundary } = await import("./ChunkErrorBoundary")

let container: HTMLDivElement
let root: Root

function Boom({ error }: { error: unknown }): ReactNode {
  throw error
}

function renderWithError(error: unknown) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <ChunkErrorBoundary label="预览">
        <Boom error={error} />
      </ChunkErrorBoundary>,
    )
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  reloadSpy.mockClear()
  // React 会把捕获到的错误打到 console.error，测试里静音
  vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  vi.restoreAllMocks()
})

describe("按需加载的局部错误边界", () => {
  it("普通渲染错误只降级成局部提示，不刷新整页", () => {
    renderWithError(new TypeError("Cannot read properties of undefined (reading 'x')"))

    expect(container.textContent).toContain("预览加载失败")
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it("拉不到 chunk 时按既有的一次刷新保护试一次", () => {
    renderWithError(new Error("Failed to fetch dynamically imported module: /assets/x.js"))

    expect(container.textContent).toContain("预览加载失败")
    expect(reloadSpy).toHaveBeenCalledTimes(1)
  })
})

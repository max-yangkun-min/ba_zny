// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  view: null as { title: string; body: string; dismiss: () => void } | null,
}))

vi.mock("./use-site-notice", () => ({
  useSiteNotice: () => mocks.view,
}))

import { SiteNoticeBanner } from "./SiteNoticeBanner"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.view = null
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  vi.useRealTimers()
  act(() => root.unmount())
  container.remove()
})

function render() {
  act(() => {
    root.render(<SiteNoticeBanner />)
  })
}

describe("SiteNoticeBanner", () => {
  it("没有可展示的通知时不渲染任何东西", () => {
    render()

    expect(container.innerHTML).toBe("")
  })

  it("展示管理员配置的标题和内容", () => {
    mocks.view = { title: "系统维护", body: "周五 22:00 停机", dismiss: vi.fn() }

    render()

    expect(container.textContent).toContain("系统维护")
    expect(container.textContent).toContain("周五 22:00 停机")
    expect(container.textContent).toContain("不再显示")
  })

  it("点“不再显示”后记录一次，并淡出", () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    mocks.view = { title: "", body: "只有正文", dismiss }

    render()
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === "不再显示",
    )
    expect(button).toBeTruthy()

    act(() => button!.click())
    expect(dismiss).not.toHaveBeenCalled()

    act(() => vi.advanceTimersByTime(200))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })
})

// @vitest-environment jsdom

import { StrictMode, act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TurnNavRail, type TurnNavItem } from "../../src/chat/TurnNavRail"

/** jsdom 没有布局：把刻度轨和活动刻度的高宽按真实形状喂进去，才看得到居中的那次滚动。 */
function stubLayout(rail: HTMLElement, activeTop: number) {
  Object.defineProperty(rail, "clientHeight", { configurable: true, value: 320 })
  Object.defineProperty(rail, "scrollHeight", { configurable: true, value: 640 })
  rail.scrollTop = 0
  const scrollTo = vi.fn((options: ScrollToOptions) => {
    rail.scrollTop = options.top ?? 0
  })
  Object.defineProperty(rail, "scrollTo", { configurable: true, value: scrollTo })
  rail.getBoundingClientRect = () => ({ top: 0, height: 320 }) as DOMRect
  for (const marker of rail.querySelectorAll<HTMLElement>("[data-nav-id]")) {
    marker.getBoundingClientRect = () => ({ top: activeTop, height: 16 }) as DOMRect
  }
  return scrollTo
}

function items(count: number): TurnNavItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `entry-${index + 1}`,
    title: `第 ${index + 1} 条发言`,
  }))
}

const mounted: Array<{ root: Root; container: HTMLElement }> = []

function render(ui: ReactElement) {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  mounted.push({ root, container })
  act(() => root.render(createElement(StrictMode, null, ui)))
  return { root, container }
}

afterEach(() => {
  act(() => {
    for (const entry of mounted.splice(0)) entry.root.unmount()
  })
  document.body.innerHTML = ""
})

describe("TurnNavRail 活动刻度", () => {
  it("目录异步补进更早的发言后，活动刻度重新回到可视范围", () => {
    const view = render(
      createElement(TurnNavRail, {
        items: items(3),
        activeTurnId: "entry-3",
        onSelectTurn: () => {},
      }),
    )
    const rail = view.container.querySelector<HTMLElement>("[data-nav-id]")?.parentElement
    expect(rail).toBeTruthy()
    const scrollTo = stubLayout(rail as HTMLElement, 600)

    // 全量目录到位：更早的条目插到前面，活动刻度被挤到下面（活动项 id 没变）。
    act(() => {
      view.root.render(
        createElement(StrictMode, null, createElement(TurnNavRail, {
          items: items(20),
          activeTurnId: "entry-3",
          onSelectTurn: () => {},
        })),
      )
    })

    // 只盯着 activeTurnId 的话这里不会重算，刻度会一直停在视口外。
    expect(scrollTo).toHaveBeenCalled()
  })

  it("活动刻度与目录都没变时不重算", () => {
    const ui = () =>
      createElement(TurnNavRail, {
        items: items(20),
        activeTurnId: "entry-3",
        onSelectTurn: () => {},
      })
    const view = render(ui())
    const rail = view.container.querySelector<HTMLElement>("[data-nav-id]")?.parentElement
    const scrollTo = stubLayout(rail as HTMLElement, 100)

    act(() => view.root.render(createElement(StrictMode, null, ui())))

    expect(scrollTo).not.toHaveBeenCalled()
  })
})

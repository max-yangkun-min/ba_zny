// @vitest-environment jsdom

import { seedOriginalProfile } from "@/agent/test/pack-profile-fixture"

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  visible: false,
  refreshSiteVisits: vi.fn(),
  summary: null as
    | { today_uv: number; today_pv: number; total_pv: number; as_of: string }
    | null,
}))

vi.mock("@/lib/site-visits", () => ({
  refreshSiteVisits: mocks.refreshSiteVisits,
  useSiteVisitsSummary: () => mocks.summary,
}))

vi.mock("@/agent/stores/runtime-features-store", () => ({
  useRuntimeFeaturesStore: (selector: (state: { siteVisitsVisible: boolean }) => unknown) =>
    selector({ siteVisitsVisible: mocks.visible }),
}))

import { SiteVisitsBadge } from "./SiteVisitsBadge"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  seedOriginalProfile()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.visible = false
  mocks.summary = null
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render() {
  act(() => {
    root.render(<SiteVisitsBadge />)
  })
}

describe("SiteVisitsBadge", () => {
  it("默认不展示，也不发只读轮询", () => {
    mocks.summary = { today_uv: 1, today_pv: 1, total_pv: 18, as_of: "2026-09-11T00:00:00Z" }

    render()

    expect(container.textContent).toBe("")
    expect(mocks.refreshSiteVisits).not.toHaveBeenCalled()
  })

  it("管理员打开后在 Chat 顶部展示三项统计", () => {
    mocks.visible = true
    mocks.summary = { today_uv: 1, today_pv: 2, total_pv: 18, as_of: "2026-09-11T00:00:00Z" }

    render()

    const text = container.textContent ?? ""
    expect(text).toContain("当前在线")
    expect(text).toContain("今日访问")
    expect(text).toContain("总访问")
    expect(text).toContain("18")
    expect(mocks.refreshSiteVisits).toHaveBeenCalled()
  })

  it("打开但首次读取还没成功时保持隐藏，不显示假零", () => {
    mocks.visible = true

    render()

    expect(container.textContent).toBe("")
  })
})

it("stops its refresh when the profile hides visits and still allows the settings view", async () => {
 const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
 const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
 mocks.visible = true
 mocks.summary = { today_uv: 1, today_pv: 2, total_pv: 3, as_of: "" }
 const clear = vi.spyOn(window,"clearInterval")
 render()
 const profile = originalProfile();profile.regions["sidebar.badges"] = []
 act(() => usePackProfileStore.setState({profile}))
 expect(container.textContent).toBe("")
 expect(clear).toHaveBeenCalled()
 act(() => root.render(<SiteVisitsBadge inSettings />))
 expect(container.textContent).toContain("总访问")
 clear.mockRestore()
})

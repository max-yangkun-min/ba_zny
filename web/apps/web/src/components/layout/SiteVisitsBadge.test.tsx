// @vitest-environment jsdom

import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { originalProfile, seedOriginalProfile } from "@/agent/test/pack-profile-fixture"

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  refreshSiteVisits: vi.fn(),
  summary: null as
    | { today_uv: number; today_pv: number; total_pv: number; as_of: string }
    | null,
}))

vi.mock("@/lib/site-visits", () => ({
  refreshSiteVisits: mocks.refreshSiteVisits,
  useSiteVisitsSummary: () => mocks.summary,
}))

import { SiteVisitsBadge } from "./SiteVisitsBadge"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  seedOriginalProfile()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.summary = null
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function showVisits() {
  const profile = originalProfile()
  profile.regions["sidebar.badges"].push({ id: "sidebar.visits", title: "访问量", regions: ["sidebar.badges"] })
  usePackProfileStore.setState({ profile })
}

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
    showVisits()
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
    showVisits()

    render()

    expect(container.textContent).toBe("")
  })
})

it("stops polling when the profile hides visits, including in settings", () => {
  showVisits()
  mocks.summary = { today_uv: 1, today_pv: 2, total_pv: 3, as_of: "" }
  const clear = vi.spyOn(window, "clearInterval")
  render()
  act(() => usePackProfileStore.setState({ profile: originalProfile() }))
  expect(container.textContent).toBe("")
  expect(clear).toHaveBeenCalled()
  act(() => root.render(<SiteVisitsBadge inSettings />))
  expect(container.textContent).toBe("")
  clear.mockRestore()
})

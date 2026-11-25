// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/agent/api/public-config"
import { HomeBrandMark } from "../home/HomeBrandMark"
import { BrandLogos, useBrandLogoState } from "./BrandLogos"
import { SidebarBrandMark } from "./SidebarBrandMark"

const mocks = vi.hoisted(() => ({
  appearance: {
    name: "领铄智能",
    productName: "Blade AI",
    browserTitle: "Blade Agent",
    logoUrl: "/api/config/public/assets/logo_url?v=logo-1",
    faviconUrl: "/images/scenes/assistant.png",
    theme: "blue",
  },
}))

vi.mock("@/agent", () => ({
  apiFetch: vi.fn(),
  resolveEffectiveTheme: () => "light",
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: null }),
  useUiStore: (selector: (state: unknown) => unknown) => selector({ theme: "light", effectiveTheme: "light" }),
}))

vi.mock("@/agent/api/public-config", () => ({
  DEFAULT_AGENT_APPEARANCE: {
    name: "领铄智能",
    productName: "Blade AI",
    browserTitle: "Blade Agent",
    logoUrl: "/images/logo-icon.png",
    faviconUrl: "/images/scenes/assistant.png",
    theme: "blue",
  },
  PUBLIC_ASSET_RECOVERY_INTERVAL: 30_000,
  useAgentAppearance: () => mocks.appearance,
  useEffectivePublicConfig: () => ({ values: {}, assets: {} }),
  useCoBrandingUrls: () => [],
}))

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined }),
}))

let root: Root | null
let container: HTMLDivElement
let latestState: ReturnType<typeof useBrandLogoState>

function Probe() {
  latestState = useBrandLogoState()
  return null
}

describe("useBrandLogoState asset recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.assign(mocks.appearance, {
      name: "领铄智能",
      productName: "Blade AI",
      logoUrl: "/api/config/public/assets/logo_url?v=logo-1",
    })
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    const nextRoot = createRoot(container)
    root = nextRoot
    act(() => nextRoot.render(<Probe />))
  })

  afterEach(() => {
    if (root) act(() => root?.unmount())
    root = null
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it("restores a configured logo after the retry interval", () => {
    expect(latestState.urls).toEqual([mocks.appearance.logoUrl])

    act(() => latestState.onUrlError(mocks.appearance.logoUrl))
    expect(latestState.urls).toEqual(["/images/logo-icon.png"])

    act(() => vi.advanceTimersByTime(PUBLIC_ASSET_RECOVERY_INTERVAL - 1))
    expect(latestState.urls).toEqual(["/images/logo-icon.png"])

    act(() => vi.advanceTimersByTime(1))
    expect(latestState.urls).toEqual([mocks.appearance.logoUrl])
  })

  it("cancels pending retries when the mark unmounts", () => {
    act(() => latestState.onUrlError(mocks.appearance.logoUrl))
    expect(vi.getTimerCount()).toBe(1)

    act(() => root?.unmount())
    root = null
    expect(vi.getTimerCount()).toBe(0)
  })

  it("renders configured names without the built-in wordmark", () => {
    act(() => root?.unmount())
    mocks.appearance.logoUrl = "/images/logo-icon.png"
    mocks.appearance.productName = "客户助手"
    mocks.appearance.name = "客户智能"

    const nextRoot = createRoot(container)
    root = nextRoot
    act(() => nextRoot.render(<BrandLogos />))

    expect(container.textContent).toContain("客户助手")
    expect(container.textContent).toContain("客户智能")
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/images/logo-icon.png")
  })

  it("renders the profile's version icon in the expanded sidebar brand mark", async () => {
    const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
    const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
    const { APP_VERSION } = await import("@/lib/app-version")
    const profile = originalProfile()
    profile.regions["sidebar.badges"] = profile.regions["sidebar.badges"].map((component) =>
      component.id === "sidebar.version" ? { ...component, icon: "rocket" } : component)
    mocks.appearance.name = "客户智能"
    try {
      act(() => {
        usePackProfileStore.setState({ profile })
        root?.render(<SidebarBrandMark />)
      })
      const icon = container.querySelector("svg.lucide-rocket")
      expect(icon).not.toBeNull()
      expect(icon?.parentElement?.textContent).toBe(APP_VERSION)
    } finally {
      act(() => usePackProfileStore.setState({ profile: null }))
    }
  })

  it.each([
    { name: "header", mark: <BrandLogos /> },
    { name: "home", mark: <HomeBrandMark /> },
    { name: "sidebar", mark: <SidebarBrandMark /> },
  ])("keeps configured names beside a custom logo in the $name mark", ({ name, mark }) => {
    act(() => root?.unmount())
    mocks.appearance.productName = "客户助手"
    mocks.appearance.name = "客户智能"

    const nextRoot = createRoot(container)
    root = nextRoot
    act(() => nextRoot.render(mark))

    expect(container.textContent).toContain("客户智能")
    if (name !== "sidebar") expect(container.textContent).toContain("客户助手")
    expect(container.querySelector("img")?.getAttribute("src")).toBe(mocks.appearance.logoUrl)
  })
})

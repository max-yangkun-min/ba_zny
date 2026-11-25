// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { apiFetch } from "@/agent/api/client"
import { normalizePublicConfig, PUBLIC_ASSET_RECOVERY_INTERVAL, publicConfigQueryKey } from "@/agent/api/public-config"
import { updateDocumentBranding, useSceneBranding } from "./use-scene-branding"

vi.mock("@/agent/api/client", () => ({ apiFetch: vi.fn(), apiFetchResponse: vi.fn() }))

vi.hoisted(() => {
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: jsdom only needs the theme listener surface.
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

describe("useSceneBranding", () => {
  let client: QueryClient
  let root: Root
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    document.title = "Blade Agent"
    client = new QueryClient()
    root = createRoot(document.createElement("div"))
  })
  afterEach(() => {
    act(() => root.unmount())
    client.clear()
    vi.unstubAllGlobals()
    vi.mocked(apiFetch).mockReset()
  })

  function mount(path: string) {
    function Probe() {
      useSceneBranding()
      return null
    }
    const { hook } = memoryLocation({ path })
    act(() => root.render(
      <QueryClientProvider client={client}>
        <Router hook={hook}><Probe /></Router>
      </QueryClientProvider>,
    ))
  }

  it.each([
    ["/projects", "software_factory_title", "智能工厂"],
    ["/studio/skill-editor", "skill_editor_title", "技能工坊"],
  ])("waits for public config before writing %s's scene name", async (path, key, title) => {
    let respond!: (config: unknown) => void
    vi.mocked(apiFetch).mockReturnValue(new Promise((resolve) => { respond = resolve }))
    mount(path)
    expect(document.title).toBe("Blade Agent")
    respond({ values: { [key]: title } })
    await act(() => vi.waitFor(() => expect(document.title).toBe(title)))
  })

  it("uses the native scene title when the response has no override", () => {
    client.setQueryData(publicConfigQueryKey, normalizePublicConfig())
    mount("/studio/skill-editor")
    expect(document.title).toBe("技能开发")
  })

  it("uses the default scene title when the public config cannot be loaded", async () => {
    vi.mocked(apiFetch).mockRejectedValue({ status: 404 })
    mount("/projects")
    await act(() => vi.waitFor(() => expect(document.title).toBe("软件工厂")))
  })
})

describe("updateDocumentBranding", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.head.innerHTML = ""
    document.title = ""
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it("sets the browser title and versioned favicon", () => {
    const existing = document.createElement("link")
    existing.rel = "icon"
    existing.type = "image/png"
    document.head.appendChild(existing)

    const cleanup = updateDocumentBranding(
      "客户工作台",
      "/api/config/public/assets/favicon_url?v=icon-1",
      "/images/scenes/assistant.png",
    )

    const link = document.querySelector<HTMLLinkElement>("link[rel='icon']")
    expect(document.title).toBe("客户工作台")
    expect(link?.getAttribute("href")).toBe(
      "/api/config/public/assets/favicon_url?v=icon-1",
    )
    expect(link?.hasAttribute("type")).toBe(false)
    cleanup()
  })

  it("retries the configured favicon after a temporary failure", () => {
    const configuredIcon = "/api/config/public/assets/favicon_url?v=broken"
    const cleanup = updateDocumentBranding(
      "客户工作台",
      configuredIcon,
      "/images/scenes/assistant.png",
    )

    const link = document.querySelector<HTMLLinkElement>("link[rel='icon']")
    link?.dispatchEvent(new Event("error"))
    expect(link?.getAttribute("href")).toBe("/images/scenes/assistant.png")
    expect(link?.onerror).toBeNull()

    vi.advanceTimersByTime(PUBLIC_ASSET_RECOVERY_INTERVAL)
    expect(link?.getAttribute("href")).toBe(configuredIcon)
    expect(link?.onerror).not.toBeNull()
    cleanup()
  })

  it("cancels a pending favicon retry when the scene changes", () => {
    const cleanup = updateDocumentBranding(
      "客户工作台",
      "/api/config/public/assets/favicon_url?v=broken",
      "/images/scenes/assistant.png",
    )
    const link = document.querySelector<HTMLLinkElement>("link[rel='icon']")
    link?.dispatchEvent(new Event("error"))

    cleanup()
    vi.advanceTimersByTime(PUBLIC_ASSET_RECOVERY_INTERVAL)

    expect(link?.getAttribute("href")).toBe("/images/scenes/assistant.png")
    expect(link?.onerror).toBeNull()
  })
})

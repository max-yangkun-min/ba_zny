// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/agent/api/public-config"
import { updateDocumentBranding } from "./use-scene-branding"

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

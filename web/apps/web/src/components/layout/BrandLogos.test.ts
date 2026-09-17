import { describe, expect, it } from "vitest"
import { DEFAULT_AGENT_APPEARANCE } from "@/agent/api/public-config"
import { parseLogoUrls, resolveBrandLogoState } from "./BrandLogos"

describe("parseLogoUrls", () => {
  it("keeps ordered HTTP logo URLs", () => {
    expect(
      parseLogoUrls([
        "http://assets.test/ours.png",
        "https://assets.test/theirs.svg",
      ]),
    ).toEqual([
      "http://assets.test/ours.png",
      "https://assets.test/theirs.svg",
    ])
  })

  it("rejects empty, malformed and executable values", () => {
    expect(
      parseLogoUrls([
        "",
        "javascript:alert(1)",
        "data:image/png;base64,abc",
        "/images/local.png",
        null,
      ]),
    ).toEqual([])
  })

  it("accepts the singular logo URL returned by public config", () => {
    expect(parseLogoUrls("http://assets.test/logo.png")).toEqual(["http://assets.test/logo.png"])
  })

})

describe("resolveBrandLogoState", () => {
  const customBranding = {
    ...DEFAULT_AGENT_APPEARANCE,
    logoUrl: "/api/config/public/assets/logo_url?v=logo-1",
  }

  it("uses the image layout for a partner logo with the built-in service logo", () => {
    const state = resolveBrandLogoState({
      branding: DEFAULT_AGENT_APPEARANCE,
      configuredUrls: ["https://partner.test/logo.png"],
      failedUrls: new Set(),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.urls).toEqual(["https://partner.test/logo.png"])
    expect(state.usesImageLayout).toBe(true)
  })

  it("keeps the icon and text layout for the built-in logo alone", () => {
    const state = resolveBrandLogoState({
      branding: DEFAULT_AGENT_APPEARANCE,
      configuredUrls: [],
      failedUrls: new Set(),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.usesImageLayout).toBe(false)
    expect(state.usesTextIdentity).toBe(false)
  })

  it("uses dynamic text instead of the built-in wordmark when names change", () => {
    const state = resolveBrandLogoState({
      branding: {
        ...DEFAULT_AGENT_APPEARANCE,
        name: "客户智能",
        productName: "客户助手",
      },
      configuredUrls: [],
      failedUrls: new Set(),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.usesImageLayout).toBe(false)
    expect(state.usesTextIdentity).toBe(true)
    expect(state.primaryLogoUrl).toBe(DEFAULT_AGENT_APPEARANCE.logoUrl)
  })

  it("prepends and deduplicates a custom service logo", () => {
    const state = resolveBrandLogoState({
      branding: customBranding,
      configuredUrls: [customBranding.logoUrl, "https://partner.test/logo.png"],
      failedUrls: new Set(),
      compact: false,
      effectiveTheme: "light",
    })
    expect(state.urls).toEqual([customBranding.logoUrl, "https://partner.test/logo.png"])
    expect(state.hasCoBranding).toBe(true)
    expect(state.usesImageLayout).toBe(true)
  })

  it("uses the image layout for a standalone custom service logo", () => {
    const state = resolveBrandLogoState({
      branding: customBranding,
      configuredUrls: [customBranding.logoUrl],
      failedUrls: new Set(),
      compact: false,
      effectiveTheme: "light",
    })
    expect(state.urls).toEqual([customBranding.logoUrl])
    expect(state.hasCoBranding).toBe(false)
    expect(state.usesImageLayout).toBe(true)
  })

  it("keeps dynamic names when a custom service logo is available", () => {
    const state = resolveBrandLogoState({
      branding: {
        ...customBranding,
        name: "客户智能",
        productName: "客户助手",
      },
      configuredUrls: [],
      failedUrls: new Set(),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.usesImageLayout).toBe(true)
    expect(state.usesTextIdentity).toBe(true)
  })

  it("keeps the image layout when a partner logo survives the custom logo", () => {
    const state = resolveBrandLogoState({
      branding: customBranding,
      configuredUrls: ["https://partner.test/logo.png"],
      failedUrls: new Set([customBranding.logoUrl]),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.urls).toEqual([
      DEFAULT_AGENT_APPEARANCE.logoUrl,
      "https://partner.test/logo.png",
    ])
    expect(state.usesImageLayout).toBe(true)
  })

  it("returns to the built-in layout while a standalone custom logo has failed", () => {
    const state = resolveBrandLogoState({
      branding: customBranding,
      configuredUrls: [],
      failedUrls: new Set([customBranding.logoUrl]),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.urls).toEqual([DEFAULT_AGENT_APPEARANCE.logoUrl])
    expect(state.usesImageLayout).toBe(false)
  })

  it("leaves co-branding layout when the partner logo fails", () => {
    const partnerLogo = "https://partner.test/logo.png"
    const state = resolveBrandLogoState({
      branding: customBranding,
      configuredUrls: [partnerLogo],
      failedUrls: new Set([partnerLogo]),
      compact: false,
      effectiveTheme: "light",
    })

    expect(state.urls).toEqual([customBranding.logoUrl])
    expect(state.hasCoBranding).toBe(false)
  })
})

import { describe, expect, it } from "vitest"
import {
  DEFAULT_AGENT_APPEARANCE,
  PUBLIC_ASSET_RECOVERY_INTERVAL,
  PUBLIC_CONFIG_REFRESH_INTERVAL,
  normalizePublicConfig,
  selectAgentAppearance,
  shouldRetryPublicConfig,
} from "./public-config"

describe("normalizePublicConfig", () => {
  it("preserves dynamic values and asset keys", () => {
    expect(
      normalizePublicConfig({
        version: 7,
        values: { name: "客户助手", future: { enabled: true } },
        assets: {
          logo_url: { url: "/api/config/public/assets/logo_url?v=logo-1" },
          login_background: { url: "/images/background.webp" },
        },
      }),
    ).toEqual({
      version: 7,
      values: { name: "客户助手", future: { enabled: true } },
      assets: {
        logo_url: { url: "/api/config/public/assets/logo_url?v=logo-1" },
        login_background: { url: "/images/background.webp" },
      },
    })
  })

  it("normalizes invalid shapes and unsafe asset URLs", () => {
    expect(
      normalizePublicConfig({
        version: 0,
        values: [],
        assets: {
          external: { url: "https://oauth.example/asset" },
          scheme_relative: { url: "//oauth.example/asset" },
          browser_external: { url: "/\\oauth.example/asset" },
        },
      }),
    ).toEqual({
      version: 1,
      values: {},
      assets: {
        external: { url: null },
        scheme_relative: { url: null },
        browser_external: { url: null },
      },
    })
  })
})

describe("selectAgentAppearance", () => {
  it("maps current appearance keys without consuming unrelated config", () => {
    const config = normalizePublicConfig({
      version: 2,
      values: {
        name: " 客户助手 ",
        product_name: "工作台",
        browser_title: "客户工作台",
        software_factory_title: "应用工坊",
        skill_editor_title: "技能工坊",
        theme: "green",
        future: true,
      },
      assets: {
        logo_url: { url: "/api/config/public/assets/logo_url?v=logo-1" },
        favicon_url: { url: "/api/config/public/assets/favicon_url?v=icon-1" },
        software_factory_logo_url: {
          url: "/api/config/public/assets/software_factory_logo_url?v=factory-1",
        },
        skill_editor_logo_url: {
          url: "/api/config/public/assets/skill_editor_logo_url?v=skill-1",
        },
      },
    })

    expect(selectAgentAppearance(config)).toEqual({
      name: "客户助手",
      productName: "工作台",
      browserTitle: "客户工作台",
      logoUrl: "/api/config/public/assets/logo_url?v=logo-1",
      faviconUrl: "/api/config/public/assets/favicon_url?v=icon-1",
      softwareFactoryTitle: "应用工坊",
      softwareFactoryLogoUrl:
        "/api/config/public/assets/software_factory_logo_url?v=factory-1",
      skillEditorTitle: "技能工坊",
      skillEditorLogoUrl: "/api/config/public/assets/skill_editor_logo_url?v=skill-1",
      theme: "green",
    })
    expect(config.values.future).toBe(true)
  })

  it("uses built-in values for empty config", () => {
    expect(selectAgentAppearance(normalizePublicConfig())).toEqual(DEFAULT_AGENT_APPEARANCE)
    expect(
      selectAgentAppearance(
        normalizePublicConfig({ version: 1, values: { name: " ", theme: "" }, assets: {} }),
      ),
    ).toEqual(DEFAULT_AGENT_APPEARANCE)
  })
})

describe("shouldRetryPublicConfig", () => {
  it("retries temporary failures without retrying client errors forever", () => {
    expect(shouldRetryPublicConfig(0, { status: 503 })).toBe(true)
    expect(shouldRetryPublicConfig(1, new TypeError("offline"))).toBe(true)
    expect(shouldRetryPublicConfig(2, { status: 503 })).toBe(false)
    expect(shouldRetryPublicConfig(0, { status: 404 })).toBe(false)
  })
})

describe("public config refresh", () => {
  it("uses one bounded interval for successful and failed snapshots", () => {
    expect(PUBLIC_CONFIG_REFRESH_INTERVAL).toBe(5 * 60_000)
  })

  // 图片自愈和配置刷新是两个节奏：合并成一个常量后，拉长刷新间隔会顺手把 Logo 重试也拖慢。
  it("keeps asset recovery independent from the config refresh interval", () => {
    expect(PUBLIC_ASSET_RECOVERY_INTERVAL).toBe(30_000)
  })
})

import { describe, expect, it } from "vitest"
import { NAV_TABS, resolveNavTabs } from "./nav-tabs"

describe("resolveNavTabs", () => {
  it("空配置回落到注册表默认：全部展示、默认名", () => {
    const tabs = resolveNavTabs([])

    expect(tabs.map((tab) => tab.id)).toEqual(NAV_TABS.map((def) => def.id))
    expect(tabs.map((tab) => tab.name)).toEqual(NAV_TABS.map((def) => def.defaultName))
  })

  it("按配置隐藏、改名、换图标、排序", () => {
    const tabs = resolveNavTabs([
      { id: "scheduled", visible: true, name: "例行工作", icon: "briefcase" },
      { id: "factory", visible: false },
    ])

    expect(tabs.map((tab) => tab.id)).toEqual(["scheduled", "skills", "knowledge", "apps"])
    expect(tabs[0].name).toBe("例行工作")
    expect(tabs[0].Icon).not.toBe(NAV_TABS.find((def) => def.id === "scheduled")!.defaultIcon)
  })

  it("打开方式：全屏页默认新开标签，右侧页默认切换，配置可覆盖", () => {
    const defaults = resolveNavTabs([])
    expect(defaults.find((tab) => tab.id === "factory")!.openMode).toBe("window")
    expect(defaults.find((tab) => tab.id === "skills")!.openMode).toBe("panel")

    const overridden = resolveNavTabs([
      { id: "factory", visible: true, open_mode: "panel" },
      { id: "skills", visible: true, open_mode: "window" },
      { id: "scheduled", visible: true, open_mode: "not-a-mode" },
    ])
    expect(overridden.find((tab) => tab.id === "factory")!.openMode).toBe("panel")
    expect(overridden.find((tab) => tab.id === "skills")!.openMode).toBe("window")
    expect(overridden.find((tab) => tab.id === "scheduled")!.openMode).toBe("window")
  })

  it("未接入能力中心时隐藏依赖它的页签，配置也压不过能力缺失", () => {
    const tabs = resolveNavTabs([{ id: "knowledge", visible: true }], { hubEnabled: false })

    expect(tabs.some((tab) => tab.id === "knowledge")).toBe(false)
    expect(tabs.some((tab) => tab.id === "factory")).toBe(true)
  })

  it("忽略未知 id 和未知图标，配置里缺的页签默认展示", () => {
    const tabs = resolveNavTabs([
      { id: "not-a-tab", visible: true },
      { id: "factory", visible: true, icon: "not-an-icon", name: "  " },
    ])

    const factory = tabs.find((tab) => tab.id === "factory")!
    expect(factory.name).toBe("软件工厂")
    expect(factory.Icon).toBe(NAV_TABS.find((def) => def.id === "factory")!.defaultIcon)
    expect(tabs.some((tab) => tab.id === "scheduled")).toBe(true)
    expect(tabs.some((tab) => tab.id === "not-a-tab")).toBe(false)
  })
})

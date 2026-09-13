import { describe, expect, it } from "vitest"
import { NAV_TABS, resolveNavTabs } from "./nav-tabs"

describe("resolveNavTabs", () => {
  it("空配置回落到注册表默认：默认展示的页签按注册表顺序出现、用默认名", () => {
    const tabs = resolveNavTabs([])
    const expected = NAV_TABS.filter((def) => def.defaultVisible !== false)

    expect(tabs.map((tab) => tab.id)).toEqual(expected.map((def) => def.id))
    expect(tabs.map((tab) => tab.name)).toEqual(expected.map((def) => def.defaultName))
  })

  it("defaultVisible: false 的页签未配置时不出现在导航里，管理员打开后才展示", () => {
    // 协同还在验证阶段，默认不进导航；管理员在导航配置里打开后才出现。
    expect(NAV_TABS.find((def) => def.id === "group-chat")!.defaultVisible).toBe(false)
    expect(resolveNavTabs([]).some((tab) => tab.id === "group-chat")).toBe(false)

    const opened = resolveNavTabs([{ id: "group-chat", visible: true }])
    expect(opened.some((tab) => tab.id === "group-chat")).toBe(true)

    // 显式隐藏与默认隐藏对配置里的其他页签没有影响。
    const openedLast = resolveNavTabs([
      { id: "group-chat", visible: true },
      { id: "skills", visible: false },
    ])
    expect(openedLast.map((tab) => tab.id)).toEqual(["group-chat", "knowledge", "apps", "factory", "scheduled"])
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

  it("打开方式：全屏页默认新开标签，聊天壳内的页面默认切换，配置可覆盖", () => {
    const defaults = resolveNavTabs([{ id: "group-chat", visible: true }])
    expect(defaults.find((tab) => tab.id === "factory")!.openMode).toBe("window")
    expect(defaults.find((tab) => tab.id === "skills")!.openMode).toBe("panel")
    // 定时任务页在聊天壳内渲染，左侧导航常驻，所以默认也是切换。
    expect(defaults.find((tab) => tab.id === "scheduled")!.openMode).toBe("panel")

    const overridden = resolveNavTabs([
      { id: "factory", visible: true, open_mode: "panel" },
      { id: "skills", visible: true, open_mode: "window" },
    ])
    expect(overridden.find((tab) => tab.id === "factory")!.openMode).toBe("panel")
    expect(overridden.find((tab) => tab.id === "skills")!.openMode).toBe("window")

    // 认不出的 open_mode 要回落到该页签自己的默认值。拿默认是「新开标签」的
    // factory 验：改用默认也是 panel 的页签，断言就分不清"回落默认"和"写死 panel"。
    const unknownMode = resolveNavTabs([
      { id: "factory", visible: true, open_mode: "not-a-mode" },
    ])
    expect(unknownMode.find((tab) => tab.id === "factory")!.openMode).toBe("window")
  })

  it("链接页签一律新开标签直指目标；伪协议和隐藏项被拒", () => {
    const tabs = resolveNavTabs([
      { id: "link-a", name: "考勤", icon: "link", url: "http://{HOST}:30500/", open_mode: "panel", visible: true },
      { id: "link-b", name: "官网", url: "https://x.bladeai.site/", open_mode: "window", visible: true },
      { id: "link-bad", name: "坏", url: "javascript:alert(1)", visible: true },
      { id: "link-hidden", name: "藏", url: "https://y.example.com/", visible: false },
    ])

    const a = tabs.find((tab) => tab.id === "link-a")!
    expect(a.kind).toBe("link")
    // 即使旧配置存过 open_mode: "panel"，内嵌已砍掉，一律按新开标签解析。
    expect(a.openMode).toBe("window")
    expect(a.href).toBe("http://{HOST}:30500/")
    const b = tabs.find((tab) => tab.id === "link-b")!
    expect(b.openMode).toBe("window")
    expect(b.href).toBe("https://x.bladeai.site/")
    expect(tabs.some((tab) => tab.id === "link-bad")).toBe(false)
    expect(tabs.some((tab) => tab.id === "link-hidden")).toBe(false)
  })

  it("残缺地址不构成链接页签", () => {
    const tabs = resolveNavTabs([
      { id: "l1", name: "a", url: "http://", visible: true },
      { id: "l2", name: "b", url: "https://?x", visible: true },
      { id: "l3", name: "c", url: "http://{HOST}:30500/", visible: true },
    ])

    expect(tabs.filter((tab) => tab.kind === "link").map((tab) => tab.id)).toEqual(["l3"])
  })

  it("未接入能力中心时隐藏依赖它的页签，配置也压不过能力缺失", () => {
    const tabs = resolveNavTabs([{ id: "knowledge", visible: true }], { hubEnabled: false })

    expect(tabs.some((tab) => tab.id === "knowledge")).toBe(false)
    expect(tabs.some((tab) => tab.id === "factory")).toBe(true)
  })

  it("忽略未知 id 和未知图标，配置里缺的页签按注册表默认处理", () => {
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

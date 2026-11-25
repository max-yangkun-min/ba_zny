import { describe, expect, it } from "vitest"
import navigationCases from "../../../../../ba/internal/pack/testdata/style-navigation.json"
import { originalProfile } from "../agent/test/pack-profile-fixture"
import { groupNavEntries, NAV_TAB_ICONS, NAV_TABS, resolveNavTabs, resolveNavEntries, type NavStoreGroup } from "./nav-tabs"

describe("resolveNavTabs", () => {
  it("空配置回落到注册表默认：默认展示的页签按注册表顺序出现、用默认名", () => {
    const tabs = resolveNavTabs([])
    const expected = NAV_TABS.filter((def) => def.defaultVisible !== false)

    expect(tabs.map((tab) => tab.id)).toEqual(expected.map((def) => def.id))
    expect(tabs.map((tab) => tab.name)).toEqual(expected.map((def) => def.defaultName))
  })

  it("defaultVisible: false 的页签未配置时不出现在导航里，管理员打开后才展示", () => {
    expect(NAV_TABS.find((def) => def.id === "group-chat")!.defaultVisible).toBe(false)
    expect(resolveNavTabs([]).some((tab) => tab.id === "group-chat")).toBe(false)

    const opened = resolveNavTabs([{ id: "group-chat", visible: true }])
    expect(opened.some((tab) => tab.id === "group-chat")).toBe(true)

    const openedLast = resolveNavTabs([
      { id: "group-chat", visible: true },
      { id: "skills", visible: false },
    ])
    expect(openedLast.map((tab) => tab.id)).toEqual(["group-chat", "connectors", "knowledge", "apps", "factory"])
  })

  it("按配置隐藏、改名、换图标、排序", () => {
    const tabs = resolveNavTabs([
      { id: "group-chat", visible: true, name: "协作工作", icon: "briefcase" },
      { id: "factory", visible: false },
    ])

    expect(tabs.map((tab) => tab.id)).toEqual(["group-chat", "connectors", "skills", "knowledge", "apps"])
    expect(tabs[0].name).toBe("协作工作")
    expect(tabs[0].Icon).not.toBe(NAV_TABS.find((def) => def.id === "group-chat")!.defaultIcon)
  })

  it("打开方式：全屏页默认新开标签，聊天壳内的页面默认切换，配置可覆盖", () => {
    const defaults = resolveNavTabs([{ id: "group-chat", visible: true }])
    expect(defaults.find((tab) => tab.id === "factory")!.openMode).toBe("window")
    expect(defaults.find((tab) => tab.id === "skills")!.openMode).toBe("panel")

    const overridden = resolveNavTabs([
      { id: "factory", visible: true, open_mode: "panel" },
      { id: "skills", visible: true, open_mode: "window" },
    ])
    expect(overridden.find((tab) => tab.id === "factory")!.openMode).toBe("panel")
    expect(overridden.find((tab) => tab.id === "skills")!.openMode).toBe("window")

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
    const tabs = resolveNavTabs([{ id: "skills", visible: true }], { hubEnabled: false })

    expect(tabs.some((tab) => tab.id === "skills")).toBe(false)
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
    expect(tabs.some((tab) => tab.id === "scheduled")).toBe(false)
    expect(tabs.some((tab) => tab.id === "not-a-tab")).toBe(false)
  })
})

describe("groupNavEntries", () => {
  it("偏好关闭（默认）时导航一个页签都不动", () => {
    const tabs = resolveNavTabs([])

    expect(groupNavEntries(tabs, false)).toEqual(tabs)
  })

  it("偏好打开时两个页签收进「商店」，占第一个成员原来的位置", () => {
    const tabs = resolveNavTabs([{ id: "apps", visible: true }])
    const entries = groupNavEntries(tabs, true)

    expect(entries.map((entry) => entry.id)).toEqual(["store", "connectors", "factory"])
    const store = entries[0] as NavStoreGroup
    expect(store.name).toBe("商店")
    expect(store.tabs.map((tab) => tab.id)).toEqual(["apps", "skills", "knowledge"])
  })

  it("分组里的页签仍是管理员配置过的那份（改名、换图标照样生效）", () => {
    const tabs = resolveNavTabs([{ id: "skills", visible: true, name: "工具箱" }])
    const store = groupNavEntries(tabs, true).find((entry) => entry.kind === "store") as NavStoreGroup

    expect(store.tabs.map((tab) => tab.name)).toEqual(["工具箱", "知识库", "应用市场"])
    expect(store.tabs.map((tab) => tab.href)).toEqual(["/skills", "/knowledge", "/app-market"])
  })

  it("成员不足两个时不分组——没接能力中心就只剩应用市场一个", () => {
    const tabs = resolveNavTabs([], { hubEnabled: false })

    expect(tabs.map((tab) => tab.id)).toEqual(["connectors", "apps", "factory"])
    expect(groupNavEntries(tabs, true)).toEqual(tabs)
  })

  it("管理员自定义链接页签正好叫 store 时，分组让出这个 id", () => {
    const tabs = resolveNavTabs([
      { id: "store", name: "内部商城", url: "https://mall.example.com/", visible: true },
    ])
    const entries = groupNavEntries(tabs, true)

    expect(entries.map((entry) => entry.id)).toEqual([
      "store",
      "connectors",
      "store-group",
      "factory",
    ])
    expect(entries[2]).toMatchObject({ kind: "store", name: "商店" })
  })
})


describe("profile navigation", () => {
  const storeComponent = { id: "nav.store", title: "商店", regions: ["nav"] }
  function withStore(source: ReturnType<typeof originalProfile>, enabled: boolean) {
    const profile = structuredClone(source)
    profile.regions.nav = profile.regions.nav.filter((c) => c.id !== "nav.store")
    if (enabled) {
      const first = profile.regions.nav.findIndex((c) => ["nav.skills", "nav.knowledge", "nav.apps"].includes(c.id))
      profile.regions.nav.splice(Math.max(first, 0), 0, storeComponent)
    }
    return profile
  }
  const profileWithOrder = (ids: string[]) => {
    const profile = originalProfile()
    const catalog = profile.regions.nav
    profile.regions.nav = ids.map((id) => catalog.find((component) => component.id === id) ?? { id, title: id, regions: ["nav"], reserved: true })
    return profile
  }
  it("keeps the original defaults with grouping on and off", () => {
    const tabs = resolveNavTabs([])
    for (const grouped of [true, false]) {
      expect(resolveNavEntries(tabs, withStore(originalProfile(), grouped))).toEqual(groupNavEntries(tabs, grouped))
    }
  })
  it("projects the store group title and icon for both sidebar renderers", () => {
    const profile = withStore(originalProfile(), true)
    profile.regions.nav = profile.regions.nav.map((component) =>
      component.id === "nav.store" ? { ...component, title: "服务目录", title_override: true, icon: "code" } : component,
    )
    const entries = resolveNavEntries(resolveNavTabs([]), profile)
    expect(entries.find((entry) => entry.kind === "store")).toMatchObject({ name: "服务目录", Icon: NAV_TAB_ICONS.code })
  })
  it("does not recreate a hidden store and follows the profile store position", () => {
    const tabs = resolveNavTabs([])
    const hidden = originalProfile()
    hidden.regions.nav = hidden.regions.nav.filter((component) => component.id !== "nav.store")
    expect(resolveNavEntries(tabs, hidden)).toEqual(tabs)
    const moved = originalProfile()
    const store = storeComponent
    moved.regions.nav = [...moved.regions.nav.filter((component) => component.id !== "nav.store"), store]
    expect(resolveNavEntries(tabs, moved).map((entry) => entry.id)).toEqual(["connectors", "factory", "store"])
  })
  it("preserves administrator ordering, links, names and group member order", () => {
    const tabs = resolveNavTabs([
      { id: "group-chat", visible: true }, { id: "apps" },
      { id: "portal", name: "Portal", url: "https://example.com/" },
      { id: "connectors" }, { id: "skills", name: "工具箱" }, { id: "knowledge" }, { id: "factory" },
    ])
    const profile = profileWithOrder(["nav.group-chat", "nav.store", "nav.apps", "admin-link.portal", "nav.connectors", "nav.skills", "nav.knowledge", "nav.factory"])
    for (const grouped of [true, false]) {
      expect(resolveNavEntries(tabs, withStore(profile, grouped))).toEqual(groupNavEntries(tabs, grouped))
    }
    const group = resolveNavEntries(tabs, withStore(profile, true)).find((entry) => entry.kind === "store") as NavStoreGroup
    expect(group.tabs.map((tab) => tab.name)).toEqual(["应用市场", "工具箱", "知识库"])
  })
  it("keeps capability checks and renders pack pages at their profile position", () => {
    const tabs = resolveNavTabs([], { hubEnabled: false })
    const profile = originalProfile()
    profile.regions.nav.splice(1, 0, { id: "case-desk.page", title: "案件台", regions: ["nav"], pack: "case-desk", kind: "iframe" })
    const entries = resolveNavEntries(tabs, withStore(profile, true))
    expect(entries.map((entry) => entry.id)).toEqual(["connectors", "case-desk.page", "apps", "factory"])
    expect(entries[1]).toMatchObject({ href: "/pack/case-desk/case-desk.page" })
    expect(resolveNavEntries(tabs, null)).toEqual([])
  })
  it("leaves the store key to a configured administrator link", () => {
    const tabs = resolveNavTabs([{ id: "store", name: "内部商城", url: "https://example.com" }])
    const profile = profileWithOrder(["admin-link.store", ...originalProfile().regions.nav.map((component) => component.id)])
    expect(resolveNavEntries(tabs, withStore(profile, true)).map((entry) => entry.id)).toEqual(["store", "connectors", "store-group", "factory"])
  })
})

it("lets the discussion style reveal the default-hidden room entry, keeping explicit administrator hides", () => {
  const profile = originalProfile()
  const room = profile.regions.nav.find(component => component.id === "nav.group-chat")!
  profile.regions.nav = [room, ...profile.regions.nav.filter(component => component.id !== room.id)]
  expect(resolveNavEntries(resolveNavTabs([], { hubEnabled: true }, profile), profile)[0]).toMatchObject({ id: "group-chat", href: "/group-chat" })
  const renamed = resolveNavTabs([{ id: "group-chat", name: "项目讨论" }], { hubEnabled: true }, profile)
  expect(resolveNavEntries(renamed, profile)[0]).toMatchObject({ id: "group-chat", name: "项目讨论" })
  const hidden = resolveNavTabs([{ id: "group-chat", visible: false }], { hubEnabled: true }, profile)
  expect(resolveNavEntries(hidden, profile).some(entry => entry.id === "group-chat")).toBe(false)
})

// Go's TestFullStyleKeepsDefaultHiddenDiscussion verifies these effective IDs
// against real full/discussion profiles for the same administrator settings.
it.each(navigationCases)("keeps full navigation unchanged for $name administrator settings", ({ tabs, full, discussion }) => {
  const source = originalProfile()
  const profileFor = (ids: string[]) => {
    const profile = originalProfile()
    profile.regions.nav = ids.map(id => source.regions.nav.find(component => component.id === id)!)
    return profile
  }
  const fullProfile = profileFor(full)
  const fullEntries = resolveNavEntries(resolveNavTabs(tabs, { hubEnabled: true }, fullProfile), fullProfile)
  expect(fullEntries.map(entry => entry.id)).toEqual(full.map(id => id.slice(4)))
  expect(fullEntries.some(entry => entry.id === "group-chat")).toBe(false)
  const discussionProfile = profileFor(discussion)
  expect(resolveNavEntries(resolveNavTabs(tabs, { hubEnabled: true }, discussionProfile), discussionProfile)[0]).toMatchObject({ id: "group-chat", href: "/group-chat" })
})

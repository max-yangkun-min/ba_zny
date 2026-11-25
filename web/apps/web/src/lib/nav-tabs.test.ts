import { describe, expect, it, vi } from "vitest"
import navigationCases from "../../../../../ba/internal/pack/testdata/style-navigation.json"
import { originalProfile } from "../agent/test/pack-profile-fixture"
import { isValidLinkTabUrl, NAV_TAB_ICONS, resolveNavEntries } from "./nav-tabs"

describe("profile navigation", () => {
  it("uses original ordering and visibility with a profile without overrides", () => {
    const profile = originalProfile()
    profile.regions.nav = profile.regions.nav.filter((component) => component.id !== "nav.group-chat")
    const entries = resolveNavEntries(profile)
    expect(entries.map((entry) => entry.id)).toEqual(["connectors", "skills", "knowledge", "apps", "factory"])
    expect(entries.at(-1)).toMatchObject({ name: "软件工厂", openMode: "window", href: "/projects" })
    expect(resolveNavEntries(profile, { hubEnabled: true, softwareFactoryTitle: "智能工厂" }).at(-1))
      .toMatchObject({ name: "智能工厂" })
    expect(resolveNavEntries(null)).toEqual([])
  })

  it.each(navigationCases)("renders the composed $name profiles in their effective order", ({ full, collaboration }) => {
    for (const ids of [full, collaboration]) {
      const profile = originalProfile()
      profile.regions.nav = ids.map((id) => profile.regions.nav.find((entry) => entry.id === id)!)
      expect(resolveNavEntries(profile).map((entry) => `nav.${entry.id}`)).toEqual(ids)
    }
  })

  it("reads the effective native title, icon, visibility and opening mode from the profile", () => {
    const profile = originalProfile()
    profile.regions.nav = [
      { id: "nav.factory", regions: ["nav"], title: "智能工厂", title_override: true, icon: "rocket", open_mode: "panel" },
      { id: "nav.group-chat", regions: ["nav"], title: "协同" },
    ]
    expect(resolveNavEntries(profile, { hubEnabled: true, softwareFactoryTitle: "应用工坊" })).toMatchObject([
      { id: "factory", name: "智能工厂", Icon: NAV_TAB_ICONS.rocket, openMode: "panel", href: "/projects" },
      { id: "group-chat", name: "协同", openMode: "panel", href: "/group-chat" },
    ])
  })

  it("keeps native capability checks and groups miniapp pages after native entries", () => {
    const profile = originalProfile()
    profile.regions.nav = profile.regions.nav.filter((component) => component.id !== "nav.group-chat")
    profile.regions.nav.splice(1, 0, { id: "case-desk.page", title: "案件台", regions: ["nav"], pack: "case-desk", kind: "iframe" })
    const entries = resolveNavEntries(profile, { hubEnabled: false })
    expect(entries.map((entry) => entry.id)).toEqual(["connectors", "apps", "factory", "miniapps"])
    expect(entries.at(-1)).toMatchObject({ kind: "miniapps", tabs: [{ href: "/pack/case-desk/case-desk.page" }] })
  })

  it("groups store members in profile order and uses the group presentation", () => {
    const profile = originalProfile()
    const find = (id: string) => profile.regions.nav.find((component) => component.id === id)!
    profile.regions.nav = [
      find("nav.connectors"),
      { id: "nav.store", title: "服务市场", title_override: true, icon: "grid", regions: ["nav"] },
      find("nav.apps"), find("nav.knowledge"), find("nav.skills"), find("nav.factory"),
    ]
    const entries = resolveNavEntries(profile)
    expect(entries.map((entry) => entry.id)).toEqual(["connectors", "store", "factory"])
    expect(entries[1]).toMatchObject({
      kind: "store", name: "服务市场", Icon: NAV_TAB_ICONS.grid,
      tabs: [{ id: "apps" }, { id: "knowledge" }, { id: "skills" }],
    })
    expect(resolveNavEntries(profile, { hubEnabled: false }).map((entry) => entry.id)).toEqual(["connectors", "apps", "factory"])
  })

  it("dispatches pack links in new tabs and omits same-origin links", () => {
    vi.stubGlobal("window", { location: new URL("https://ba.example/chat") })
    try {
      const profile = originalProfile()
      profile.regions.nav = [
        { id: "unit.portal", pack: "unit", kind: "link", title: "办公系统", url: "https://oa.example", regions: ["nav"] },
        { id: "unit.same", pack: "unit", kind: "link", title: "本站", url: "https://{HOST}/files", regions: ["nav"] },
        { id: "unit.start", pack: "unit", kind: "action", title: "提问", action: { type: "new_chat" }, regions: ["nav"] },
      ]
      expect(resolveNavEntries(profile)).toMatchObject([
        { kind: "link", name: "办公系统", href: "https://oa.example", openMode: "window" },
        { kind: "action", name: "提问", component: { action: { type: "new_chat" } } },
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(["javascript:alert(1)", "https://", "https:// ex.com", "https://example.com:abc", "https://256.256.256.256"])(
    "rejects %s as a navigation URL", (url) => expect(isValidLinkTabUrl(url)).toBe(false),
  )
})

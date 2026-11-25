import { beforeEach, describe, expect, it } from "vitest"
import { originalProfile, seedOriginalProfile } from "../test/pack-profile-fixture"
import { usePackProfileStore } from "../stores/pack-profile-store"
import { availableRightTabs, canRevealRightTab, rightTabRegistry, rightTabPresentation, type RightTabContext } from "./right-tab-registry"
const context: RightTabContext = { sessionId: "s", isAppDev: false, hasPlan: true, hasSkillTest: false, hasExtraTabs: false, hasBrowserMirror: true, hasPhonePreview: true, agentUsedBrowser: true, agentBrowserActive: false, showBoard: true }
beforeEach(seedOriginalProfile)
describe("right tab registry", () => {
  it("obeys the server order and suppresses hidden browser reveals", () => {
    const profile = originalProfile()
    profile.regions.right = profile.regions.right.filter((c) => c.id !== "right.browser").reverse()
    usePackProfileStore.setState({ profile })
    expect(canRevealRightTab("browser")).toBe(false)
    const tabs = availableRightTabs(context)
    expect(tabs.map(([id]) => id)).not.toContain("browser")
    expect(tabs[0][0]).toBe("vibe-board")
    expect(canRevealRightTab("phone")).toBe(true)
    expect(rightTabRegistry.every((entry) => typeof entry.load === "function")).toBe(true)
  })
  it("keeps the file modes while applying presentation overrides to ordinary and extra tabs", () => {
    const profile = originalProfile()
    profile.regions.right = profile.regions.right.map((c) => ["right.files", "right.members"].includes(c.id)
      ? { ...c, title: "我的资料", title_override: true, icon: "folder" } : c)
    const workspace = availableRightTabs({ ...context, isAppDev: true }, [{ id: "members", label: "成员" }], profile)
    expect(workspace).toContainEqual(["files", "代码"])
    expect(workspace).toContainEqual(["members", "我的资料"])
    expect(rightTabPresentation(profile, "files")).toEqual({ label: undefined, icon: undefined })
    expect(rightTabPresentation(profile, "members")).toMatchObject({ label: "我的资料", icon: expect.anything() })
  })
  it("does not guess a layout before the account profile loads", () => {
    usePackProfileStore.setState({ profile: null })
    expect(availableRightTabs(context)).toEqual([])
    expect(canRevealRightTab("browser")).toBe(false)
    expect(canRevealRightTab("text-editor")).toBe(true)
  })
})

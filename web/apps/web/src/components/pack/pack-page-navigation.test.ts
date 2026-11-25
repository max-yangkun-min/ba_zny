import { afterEach, expect, it, vi } from "vitest"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import { openPackPageTarget } from "./pack-page-navigation"

const mocks = vi.hoisted(() => ({ session: { id: "s1", solution_id: "" }, collapse: vi.fn() }))
vi.mock("@/agent/runtime/session-cache", () => ({ findCachedSession: () => mocks.session }))
vi.mock("@/agent/stores/session-store", () => ({ useSessionStore: { getState: () => ({ activeSessionId: "s1" }) } }))
vi.mock("@/agent/stores/ui-store", () => ({ useUiStore: { getState: () => ({ setRightPanelCollapsed: mocks.collapse }) } }))
vi.mock("@/components/session/session-list-utils", () => ({ isGeneralChatSolutionId: (id: string) => id === "general_chat" }))

afterEach(() => {
  vi.unstubAllGlobals()
  mocks.collapse.mockClear()
  usePackProfileStore.setState({ profile: null })
})

it("deep links to a right miniapp on both layouts and expands the desktop panel only", () => {
  const profile = originalProfile()
  profile.regions.right.push({ id: "cases.board", pack: "cases", title: "案件台", kind: "iframe", regions: ["right"] })
  usePackProfileStore.setState({ profile })
  const matchMedia = vi.fn((query: string) => ({ matches: query === "(max-width: 767px)" }))
  vi.stubGlobal("window", { matchMedia })
  const navigate = vi.fn()
  expect(openPackPageTarget("cases", "cases.board", navigate)).toBe(true)
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/chat/s1?right_panel=cases.board")
  expect(mocks.collapse).not.toHaveBeenCalled()
  matchMedia.mockReturnValue({ matches: false })
  expect(openPackPageTarget("cases", "cases.board", navigate)).toBe(true)
  expect(navigate).toHaveBeenLastCalledWith("/chat/s1?right_panel=cases.board")
  expect(mocks.collapse).toHaveBeenCalledExactlyOnceWith(false)
})

it("opens grouped native entries from the effective profile and rejects hidden entries", () => {
  const profile = originalProfile()
  const hubEnabled = useRuntimeFeaturesStore.getState().hubEnabled
  useRuntimeFeaturesStore.setState({ hubEnabled: true })
  usePackProfileStore.setState({ profile })
  const navigate = vi.fn()
  try {
    expect(openPackPageTarget("cases", "nav.skills", navigate)).toBe(true)
    expect(navigate).toHaveBeenCalledWith("/skills")
    profile.regions.nav = profile.regions.nav.filter((component) => component.id !== "nav.skills")
    expect(openPackPageTarget("cases", "nav.skills", navigate)).toBe(false)
    expect(navigate).toHaveBeenCalledTimes(1)
  } finally {
    useRuntimeFeaturesStore.setState({ hubEnabled })
  }
})

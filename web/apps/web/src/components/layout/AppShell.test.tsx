// @vitest-environment jsdom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { useUiStore } from "@/agent"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import { AppShell } from "./AppShell"

vi.mock("@/agent", async () => {
  const { create } = await import("zustand")
  return {
    useSessionState: () => [],
    useSessionStore: () => "s1",
    useUiStore: create<{
      rightPanelCollapsed: boolean
      setRightPanelCollapsed: (collapsed: boolean) => void
      artifacts: unknown[]
      removeArtifactByKey: () => void
    }>((set) => ({
      rightPanelCollapsed: false,
      artifacts: [],
      removeArtifactByKey: () => {},
      setRightPanelCollapsed: (rightPanelCollapsed) => set({ rightPanelCollapsed }),
    })),
  }
})
vi.mock("@/agent/chat-host/ChatHostProvider", () => ({
  PlanPanelHost: ({ children }: { children: ReactNode }) => children,
}))
vi.mock("@/stores/config-store", () => ({ useConfigStore: () => "" }))
vi.mock("./ResizeHandle", () => ({ PanelSeparator: () => null, safeLayoutStorage: undefined }))
vi.mock("./CenterPanel", () => ({ CenterPanel: () => <div>聊天正文</div> }))
vi.mock("./RightPanel", () => ({
  RightPanel: ({ workspaceInitialTab }: { workspaceInitialTab?: string }) => <div>右侧页签 {workspaceInitialTab}</div>,
}))
vi.mock("./SessionTitleBar", () => ({ SessionTitleBar: () => null }))
vi.mock("./SiteVisitsBadge", () => ({ SiteVisitsBadge: () => null }))
vi.mock("./UnifiedHeader", () => ({ UnifiedHeader: () => null }))

it("opens a valid explicit right tab at 800px while ordinary chat starts collapsed", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width: 900px)",
    addEventListener() {},
    removeEventListener() {},
  }))
  const location = memoryLocation({ path: "/chat/s1" })
  const profile = originalProfile()
  profile.regions.right.push({ id: "cases.board", pack: "cases", title: "案件台", kind: "iframe", regions: ["right"] })
  usePackProfileStore.setState({ profile: null })
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => root.render(<Router hook={location.hook} searchHook={location.searchHook}><AppShell /></Router>))
    expect(container.textContent).toContain("聊天正文")
    await act(async () => location.navigate("/chat/s1?right_panel=cases.board"))
    expect(container.textContent).toContain("聊天正文")

    await act(async () => usePackProfileStore.setState({ profile }))
    expect(container.textContent).toContain("右侧页签 cases.board")
    await act(async () => useUiStore.getState().setRightPanelCollapsed(true))
    expect(container.textContent).toContain("聊天正文")
  } finally {
    await act(async () => root.unmount())
    usePackProfileStore.setState({ profile: null })
    vi.unstubAllGlobals()
  }
})

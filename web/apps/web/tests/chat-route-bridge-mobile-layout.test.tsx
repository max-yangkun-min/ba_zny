// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  if (!window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as typeof window.matchMedia
  }
  return {
    mobile: true,
    navigate: vi.fn(),
    session: {
      id: "session-1",
      solution_id: "custom-solution",
    },
  }
})

vi.mock("@/agent", () => ({
  apiFetchText: vi.fn(),
  fetchSessionDetail: vi.fn(),
  getSocket: () => ({ onSessionUpdated: () => () => {} }),
  findCachedSession: (sessionId: string) => (sessionId === mocks.session.id ? mocks.session : undefined),
  sendSessionMessage: vi.fn(),
  useConnectionStore: (selector: (state: { status: string }) => unknown) =>
    selector({ status: "connected" }),
  useSessionStore: Object.assign(
    (selector: (state: { activeSessionId: string | null }) => unknown) =>
      selector({ activeSessionId: "session-1" }),
    {
      getState: () => ({
        activeSessionId: "session-1",
        setActiveSession: vi.fn(),
      }),
    },
  ),
  useUiBridgeStore: { getState: vi.fn() },
  useUiStore: { getState: vi.fn() },
}))
vi.mock("@/hooks/use-is-mobile", () => ({ useIsMobile: () => mocks.mobile }))
vi.mock("@/stores/render-mode-store", () => ({
  useRenderModeStore: (selector: (state: { renderMode: string }) => unknown) =>
    selector({ renderMode: "full" }),
}))
vi.mock("wouter", () => ({ useLocation: () => [window.location.pathname, mocks.navigate] }))
vi.mock("../src/components/session/use-open-session-file-query", () => ({
  useOpenSessionFileQuery: vi.fn(),
}))
vi.mock("../src/components/layout/AppShell", () => ({
  AppShell: () => <div data-testid="desktop-chat" />,
}))
vi.mock("../src/components/mobile/MobileChatPage", () => ({
  MobileChatPage: () => <div data-testid="mobile-chat" />,
}))

import { ChatRouteBridge } from "../src/components/layout/ChatRouteBridge"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

describe("ChatRouteBridge 移动布局", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    mocks.navigate.mockReset()
    window.history.replaceState(null, "", "/sol/custom-solution/sess/session-1")
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("Solution 默认布局关闭路由重定向后仍使用移动聊天壳", async () => {
    await act(async () =>
      root.render(
        <ChatRouteBridge sessionId="session-1" redirectSolutionSessions={false} />,
      ),
    )

    expect(container.querySelector('[data-testid="mobile-chat"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="desktop-chat"]')).toBeNull()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})

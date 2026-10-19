// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/chat/session-1?file=output%2Freport.md&name=report.md" }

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
      selector({ activeSessionId: null }),
    {
      getState: () => ({
        activeSessionId: null,
        setActiveSession: vi.fn(),
      }),
    },
  ),
  useUiBridgeStore: { getState: vi.fn() },
  useUiStore: { getState: vi.fn() },
}))
vi.mock("@/hooks/use-is-mobile", () => ({ useIsMobile: () => false }))
vi.mock("@/stores/render-mode-store", () => ({
  useRenderModeStore: (selector: (state: { renderMode: string }) => unknown) =>
    selector({ renderMode: "full" }),
}))
vi.mock("wouter", () => ({ useLocation: () => [window.location.pathname, mocks.navigate] }))
vi.mock("../src/components/session/use-open-session-file-query", () => ({
  useOpenSessionFileQuery: vi.fn(),
}))
vi.mock("../src/components/layout/AppShell", () => ({ AppShell: () => null }))
vi.mock("../src/components/mobile/MobileChatPage", () => ({ MobileChatPage: () => null }))

import { ChatRouteBridge } from "../src/components/layout/ChatRouteBridge"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

describe("ChatRouteBridge global-search redirect", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    mocks.navigate.mockReset()
    window.history.replaceState(
      null,
      "",
      "/chat/session-1?file=output%2Freport.md&name=report.md",
    )
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("keeps the file hand-off when redirecting a Solution session", async () => {
    await act(async () => root.render(<ChatRouteBridge sessionId="session-1" />))

    expect(mocks.navigate).toHaveBeenCalledWith(
      "/sol/custom-solution/sess/session-1?file=output%2Freport.md&name=report.md",
    )
  })
})

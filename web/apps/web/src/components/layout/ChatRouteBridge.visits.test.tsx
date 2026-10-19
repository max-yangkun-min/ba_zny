// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  location: "/chat/first",
  navigate: vi.fn(),
  markHopNavigation: vi.fn(),
  sessionStore: {
    activeSessionId: "first",
  },
  cachedSessions: [{ id: "second", solution_id: "app-dev" }],
  sessionUpdatedHandlers: new Set<(data: { session_id?: string; project_id?: number }) => void>(),
  fetchSessionDetail: vi.fn(),
}))

vi.mock("@/agent", () => ({
  apiFetchText: vi.fn().mockRejectedValue(new Error("no preview")),
  fetchSessionDetail: mocks.fetchSessionDetail,
  findCachedSession: (sessionId: string) => mocks.cachedSessions.find((session) => session.id === sessionId),
  getSocket: () => ({
    onSessionUpdated: (handler: (data: { session_id?: string; project_id?: number }) => void) => {
      mocks.sessionUpdatedHandlers.add(handler)
      return () => mocks.sessionUpdatedHandlers.delete(handler)
    },
  }),
  sendSessionMessage: vi.fn(),
  useConnectionStore: () => "disconnected",
  useSessionStore: Object.assign(
    (selector: (state: typeof mocks.sessionStore) => unknown) => selector(mocks.sessionStore),
    { getState: () => mocks.sessionStore },
  ),
  useUiBridgeStore: {},
  useUiStore: {},
}))
vi.mock("wouter", () => ({ useLocation: () => [mocks.location, mocks.navigate] }))
vi.mock("@/hooks/use-is-mobile", () => ({ useIsMobile: () => false }))
vi.mock("@/agent/lib/connection-prompts", () => ({
  getConnectionPrompt: vi.fn(),
  parseConnectionProvider: () => null,
}))
vi.mock("../session/session-list-utils", () => ({
  isGeneralChatSolutionId: (solutionId: string | null | undefined) =>
    (solutionId ?? "").trim() === "general_chat",
}))
vi.mock("@/stores/render-mode-store", () => ({ useRenderModeStore: () => "lite" }))
vi.mock("@/lib/site-visits", () => ({ markHopNavigation: mocks.markHopNavigation }))
vi.mock("./AppShell", () => ({ AppShell: () => null }))
vi.mock("../mobile/MobileChatPage", () => ({ MobileChatPage: () => null }))
vi.mock("./PageLoadingSkeleton", () => ({ PageLoadingSkeleton: () => null }))
vi.mock("../session/use-open-session-file-query", () => ({ useOpenSessionFileQuery: () => {} }))

import { ChatRouteBridge } from "./ChatRouteBridge"

it("复用会话路由组件时标记当前跳板地址，不标记首次挂载地址", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<ChatRouteBridge sessionId="first" />)
    })
    expect(mocks.markHopNavigation).not.toHaveBeenCalled()
    mocks.location = "/chat/second"
    await act(async () => {
      root.render(<ChatRouteBridge sessionId="second" />)
    })
    expect(mocks.markHopNavigation).toHaveBeenCalledExactlyOnceWith("/chat/second")
    expect(mocks.navigate).toHaveBeenCalledWith("/sol/app-dev/sess/second")
  } finally {
    act(() => root.unmount())
  }
})

it("普通对话升级为软件工厂会话后切到 Solution 路由", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.navigate.mockClear()
  mocks.markHopNavigation.mockClear()
  mocks.location = "/chat/first"
  mocks.sessionStore.activeSessionId = "first"
  mocks.cachedSessions = []
  mocks.fetchSessionDetail.mockResolvedValue({ id: "first", solution_id: "app-dev" })
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<ChatRouteBridge sessionId="first" />)
    })
    await act(async () => {
      for (const handler of mocks.sessionUpdatedHandlers) {
        handler({ session_id: "first", project_id: 42 })
      }
    })
    expect(mocks.navigate).toHaveBeenCalledWith("/sol/app-dev/sess/first")
  } finally {
    act(() => root.unmount())
  }
})

it("普通对话仍是 general_chat 时不因拿到项目而切路由", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.navigate.mockClear()
  mocks.location = "/chat/first"
  mocks.sessionStore.activeSessionId = "first"
  mocks.cachedSessions = []
  mocks.fetchSessionDetail.mockResolvedValue({ id: "first", solution_id: "general_chat" })
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<ChatRouteBridge sessionId="first" />)
    })
    await act(async () => {
      for (const handler of mocks.sessionUpdatedHandlers) {
        handler({ session_id: "first", project_id: 42 })
      }
    })
    expect(mocks.navigate).not.toHaveBeenCalledWith("/sol/general_chat/sess/first")
  } finally {
    act(() => root.unmount())
  }
})

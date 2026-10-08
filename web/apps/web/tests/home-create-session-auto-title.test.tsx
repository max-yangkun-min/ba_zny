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
    apiFetch: vi.fn(),
    navigate: vi.fn(),
    registerCreatedSession: vi.fn(),
    patchSessionCaches: vi.fn(),
    setMode: vi.fn(),
    send: vi.fn(),
  }
})

vi.mock("@/agent", () => ({
  apiFetch: mocks.apiFetch,
  buildMessageContent: vi.fn((text) => text),
  invalidateChatGroupQueries: vi.fn(),
  patchSessionCaches: mocks.patchSessionCaches,
  registerCreatedSession: mocks.registerCreatedSession,
  sendSessionMessage: mocks.send,
  sessionsApi: {},
  uploadFiles: vi.fn(),
  useSessionStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      setMode: mocks.setMode,
    }),
}))
vi.mock("../src/agent/stores/auth-store", () => ({
  useAuthStore: {
    getState: () => ({ user: { id: "user-a" }, token: "token", socketAuthToken: null, authEpoch: 1, loggingOut: false }),
  },
}))
vi.mock("wouter", () => ({ useLocation: () => ["/", mocks.navigate] }))
vi.mock("../src/components/layout/ChatRouteBridge", () => ({ ChatRouteBridge: () => null }))

import { useCreateSession } from "../src/components/home/use-create-session"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

describe("home session auto title", () => {
  let container: HTMLDivElement
  let root: Root
  let createSession: ReturnType<typeof useCreateSession> | null

  function Harness() {
    createSession = useCreateSession()
    return null
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.apiFetch.mockResolvedValue({ session_id: "session-1" })
    mocks.send.mockResolvedValue(true)
    createSession = null
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("keeps the persisted title empty until the post-chat title generator runs", async () => {
    await act(async () => root.render(<Harness />))

    await act(async () => {
      await createSession?.({
        text: "解释一下为什么自动标题没有生效",
        attachments: [],
        isPlanningMode: false,
        isAppDevMode: false,
        model: null,
        thinkingEnabled: undefined,
        reasoningLevel: undefined,
      })
    })

    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/sessions",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          intent: "",
          model: null,
          enable_thinking: undefined,
          solution_id: "general_chat",
          runtime_type: "sandbox",
        }),
      }),
    )
    expect(mocks.registerCreatedSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "session-1", intent: "" }),
      "executing",
    )
    expect(mocks.patchSessionCaches).toHaveBeenCalledWith("session-1", { intent: "" })
    expect(mocks.send).toHaveBeenCalledWith(
      "session-1",
      "解释一下为什么自动标题没有生效",
      "executing",
      undefined,
      expect.any(Object),
    )
  })
})

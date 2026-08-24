// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useChatStore } from "../../stores/chat-store"
import { ChatView } from "./ChatView"

const mockBladeClient = vi.hoisted(() => ({
  sessions: {
    listResultFeedback: () => new Promise<never>(() => {}),
  },
}))

vi.mock("../../hooks/use-chat", () => ({
  useChat: () => ({
    messages: [],
    isStreaming: false,
    isStopping: false,
    send: vi.fn(),
    append: vi.fn(),
    stop: vi.fn(),
  }),
}))

vi.mock("../../hooks/use-session-history", () => ({
  useIsSessionHistoryLoading: () => false,
}))

vi.mock("../../provider", () => ({
  useBladeClient: () => mockBladeClient,
}))

vi.mock("./ChatInput", () => ({ ChatInput: () => <div /> }))
vi.mock("./ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("./SessionReplayBar", () => ({ SessionReplayBar: () => null }))
vi.mock("./CurrentPlanPanel", () => ({ CurrentPlanPanel: () => null }))
vi.mock("./LiteMessageList", () => ({ LiteMessageList: () => <div>消息列表</div> }))

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  useChatStore.setState({ turns: {} })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("ChatView", () => {
  it("会话投影尚未初始化时仍能稳定渲染", () => {
    expect(() => {
      act(() => root.render(<ChatView sessionId="new-session" renderMode="lite" />))
    }).not.toThrow()

    expect(container.textContent).toContain("消息列表")
  })
})

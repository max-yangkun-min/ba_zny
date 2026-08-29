// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useChatStore } from "../../stores/chat-store"
import { useSessionStore } from "../../stores/session-store"
import { ChatView } from "./ChatView"

const mockBladeClient = vi.hoisted(() => ({
  sessions: {
    listResultFeedback: () => new Promise<never>(() => {}),
  },
}))

const liteListState = vi.hoisted(() => ({
  onLoadOlder: undefined as ((beforeCommit?: () => void) => Promise<boolean>) | undefined,
  historyLoadRevision: 0,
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
vi.mock("./LiteMessageList", () => ({
  LiteMessageList: (props: {
    onLoadOlder?: (beforeCommit?: () => void) => Promise<boolean>
    historyLoadRevision?: number
  }) => {
    liteListState.onLoadOlder = props.onLoadOlder
    liteListState.historyLoadRevision = props.historyLoadRevision ?? 0
    return <div>消息列表</div>
  },
}))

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
  useSessionStore.setState({ historyNextBefore: {}, historyWindowRevision: {} })
  liteListState.onLoadOlder = undefined
  liteListState.historyLoadRevision = 0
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

  it("游标更新与修复恢复时保持回调稳定并重试观察", () => {
    act(() => root.render(<ChatView sessionId="s1" renderMode="lite" />))
    expect(liteListState.onLoadOlder).toBeUndefined()

    act(() => {
      useSessionStore.setState((state) => ({
        historyNextBefore: { ...state.historyNextBefore, s1: "older-anchor" },
        historyWindowRevision: { ...state.historyWindowRevision, s1: 1 },
      }))
    })
    const first = liteListState.onLoadOlder
    expect(first).toEqual(expect.any(Function))

    act(() => {
      useSessionStore.setState((state) => ({
        historyNextBefore: { ...state.historyNextBefore, s1: "oldest-anchor" },
      }))
    })
    expect(liteListState.onLoadOlder).toBe(first)
    expect(liteListState.historyLoadRevision).toBe(1)

    act(() => {
      useSessionStore.setState((state) => ({
        historyNextBefore: { ...state.historyNextBefore, s1: null },
      }))
    })
    expect(liteListState.onLoadOlder).toBe(first)
    expect(liteListState.historyLoadRevision).toBe(1)

    act(() => {
      useSessionStore.setState((state) => ({
        historyNextBefore: { ...state.historyNextBefore, s1: "repaired-anchor" },
        historyWindowRevision: { ...state.historyWindowRevision, s1: 2 },
      }))
    })
    expect(liteListState.onLoadOlder).toBe(first)
    expect(liteListState.historyLoadRevision).toBe(2)

    act(() => {
      useSessionStore.setState((state) => ({
        historyNextBefore: { ...state.historyNextBefore, s1: null },
      }))
    })

    act(() => root.render(<ChatView sessionId="s2" renderMode="lite" />))
    expect(liteListState.onLoadOlder).toBeUndefined()

    act(() => root.render(<ChatView sessionId="s1" renderMode="lite" />))
    expect(liteListState.onLoadOlder).toBeUndefined()
  })
})

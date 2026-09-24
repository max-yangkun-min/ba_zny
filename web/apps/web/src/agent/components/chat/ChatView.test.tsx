// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { QueuedMessage } from "@blade-hq/agent-client"
import { ChatView, nextQueuedOrder } from "./ChatView"
import { type FakeSession, registerFakeSession } from "./test-fake-session"

const mockBladeClient = vi.hoisted(() => ({
  sessions: {
    listResultFeedback: () => new Promise<never>(() => {}),
    // ChatView 挂载时会拉一次全量目录（画"消息历史"侧栏）。不 stub 的话会走到
    // 真实 SDK 客户端，在没 bootstrap 的测试环境里直接抛错。
  },
}))

// 会话 store 的取数走 agent/api/client.ts → bootstrap 的单例客户端（不是
// provider），所以这里要单独把这个单例换成桩，否则任何会发请求的 action
// （例如新加的 loadTurnIndex）都会抛 "bootstrapBladeClient() must be called"。
vi.mock("../../bootstrap", () => ({
  getBootstrappedClient: () => mockBladeClient,
  bootstrapBladeClient: () => mockBladeClient,
}))

const liteListState = vi.hoisted(() => ({
  onLoadOlder: undefined as ((beforeCommit?: () => void) => Promise<boolean>) | undefined,
  historyLoadRevision: 0,
}))

const chatQueue = vi.hoisted(() => ({
  snapshot: {
    session_id: "",
    revision: 0,
    paused: false,
    pause_reason: null as string | null,
    items: [] as Array<{
      id: string
      content: string
      position: number
      version: number
      status: "pending"
      created_at: string
      updated_at: string
    }>,
  },
}))

const chatWiring = vi.hoisted(() => ({
  send: vi.fn(),
  inputProps: undefined as Record<string, unknown> | undefined,
}))

vi.mock("../../runtime/use-chat-actions", () => ({
  useChatActions: () => ({
    isStopping: false,
    send: chatWiring.send,
    stop: vi.fn(),
    queueNotice: null,
    pendingQueueItemId: null,
    queueMessage: vi.fn(),
    updateQueuedMessage: vi.fn(),
    reorderQueuedMessages: vi.fn(),
    cancelQueuedMessage: vi.fn(),
    deliverQueuedMessage: vi.fn(),
    resumeQueue: vi.fn(),
  }),
}))

// 会话详情走 React Query；这里只测 ChatView 自己的接线，不挂 QueryClientProvider。
vi.mock("../../runtime/session-cache", async () => ({
  ...(await vi.importActual("../../runtime/session-cache")),
  useSessionDetail: () => undefined,
}))

vi.mock("../../provider", () => ({
  useBladeClient: () => mockBladeClient,
}))

vi.mock("./ChatInput", () => ({
  ChatInput: (props: Record<string, unknown>) => {
    chatWiring.inputProps = props
    return <div />
  },
}))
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
  // developer 视图里的耗时瀑布用 use-stick-to-bottom，它会 new ResizeObserver；
  // jsdom 没有这个 API，不补就会在渲染阶段直接抛。
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    },
  )
  liteListState.onLoadOlder = undefined
  liteListState.historyLoadRevision = 0
  chatWiring.send.mockClear()
  chatWiring.inputProps = undefined
  chatQueue.snapshot = {
    session_id: "",
    revision: 0,
    paused: false,
    pause_reason: null,
    items: [],
  }
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

const fakeSessions: FakeSession[] = []

/** 登记一个静态会话（队列等状态取自 chatQueue）；测试结束统一注销。 */
function fakeSession(sessionId: string, initial: Parameters<typeof registerFakeSession>[1] = {}) {
  const fake = registerFakeSession(sessionId, { queue: chatQueue.snapshot, ...initial })
  fakeSessions.push(fake)
  return fake
}

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  for (const fake of fakeSessions.splice(0)) fake.dispose()
})

describe("ChatView", () => {
  it("会话投影尚未初始化时仍能稳定渲染", () => {
    expect(() => {
      act(() => root.render(<ChatView sessionId="new-session" renderMode="lite" />))
    }).not.toThrow()

    expect(container.textContent).toContain("消息列表")
  })

  it("游标更新与修复恢复时保持回调稳定并重试观察", () => {
    const s1 = fakeSession("s1")
    fakeSession("s2")
    act(() => root.render(<ChatView sessionId="s1" renderMode="lite" />))
    expect(liteListState.onLoadOlder).toBeUndefined()

    act(() => s1.update({ nextBefore: "older-anchor", historyRevision: 1 }))
    const first = liteListState.onLoadOlder
    expect(first).toEqual(expect.any(Function))

    act(() => s1.update({ nextBefore: "oldest-anchor" }))
    expect(liteListState.onLoadOlder).toBe(first)
    expect(liteListState.historyLoadRevision).toBe(1)

    act(() => s1.update({ nextBefore: null }))
    expect(liteListState.onLoadOlder).toBe(first)
    expect(liteListState.historyLoadRevision).toBe(1)

    act(() => s1.update({ nextBefore: "repaired-anchor", historyRevision: 2 }))
    expect(liteListState.onLoadOlder).toBe(first)
    expect(liteListState.historyLoadRevision).toBe(2)

    act(() => s1.update({ nextBefore: null }))

    act(() => root.render(<ChatView sessionId="s2" renderMode="lite" />))
    expect(liteListState.onLoadOlder).toBeUndefined()

    act(() => root.render(<ChatView sessionId="s1" renderMode="lite" />))
    expect(liteListState.onLoadOlder).toBeUndefined()
  })
})

describe("nextQueuedOrder", () => {
  function item(id: string, status: QueuedMessage["status"]): QueuedMessage {
    return {
      id,
      content: id,
      position: 0,
      version: 1,
      status,
      created_at: "2026-09-10T00:00:00Z",
      updated_at: "2026-09-10T00:00:00Z",
    }
  }

  it("提交的是完整 pending 顺序，delivering 条目被排除", () => {
    const items = [item("a", "pending"), item("b", "delivering"), item("c", "pending")]

    expect(nextQueuedOrder(items, "c", -1)).toEqual(["c", "a"])
    expect(nextQueuedOrder(items, "a", 1)).toEqual(["c", "a"])
  })

  it("越界或不在 pending 里的条目不产生顺序", () => {
    const items = [item("a", "pending"), item("b", "delivering"), item("c", "pending")]

    expect(nextQueuedOrder(items, "a", -1)).toBeNull()
    expect(nextQueuedOrder(items, "c", 1)).toBeNull()
    expect(nextQueuedOrder(items, "b", 1)).toBeNull()
    expect(nextQueuedOrder(items, "missing", 1)).toBeNull()
  })
})

describe("ChatView 队列面板", () => {
  it("有等待消息时在输入框上方渲染服务端队列", () => {
    chatQueue.snapshot = {
      session_id: "queue-session",
      revision: 3,
      paused: true,
      pause_reason: "user_stop",
      items: [
        {
          id: "item-1",
          content: "补一条日志",
          position: 0,
          version: 1,
          status: "pending",
          created_at: "2026-09-10T00:00:00Z",
          updated_at: "2026-09-10T00:00:00Z",
        },
      ],
    }

    fakeSession("queue-session")
    act(() => root.render(<ChatView sessionId="queue-session" renderMode="lite" />))

    expect(container.textContent).toContain("待执行 · 1")
    expect(container.textContent).toContain("补一条日志")
    expect(container.textContent).toContain("已暂停")
  })

  it("有等待消息时输入框上两角改直角，跟队列拼起来", () => {
    chatQueue.snapshot = {
      session_id: "queue-session",
      revision: 3,
      paused: false,
      pause_reason: null,
      items: [
        {
          id: "item-1",
          content: "补一条日志",
          position: 0,
          version: 1,
          status: "pending",
          created_at: "2026-09-10T00:00:00Z",
          updated_at: "2026-09-10T00:00:00Z",
        },
      ],
    }

    fakeSession("queue-session")
    act(() => root.render(<ChatView sessionId="queue-session" renderMode="lite" />))

    // 队列面板比输入框窄一圈，贴在上面；输入框上角若还是圆弧，那两段弧会从
    // 面板两侧露出来，就是用户看到的两个尖角。
    expect(chatWiring.inputProps?.mergesWithPanelAbove).toBe(true)
    // 队列内容和输入框必须用同一个宽度来源，否则两种布局里总有一种对不齐。
    expect(chatWiring.inputProps?.maxWidthClassName).toContain("max-w-3xl")
  })

  it("输入框提交声明运行中排队（这个宿主渲染了队列面板）", async () => {
    fakeSession("queue-session")
    act(() => root.render(<ChatView sessionId="queue-session" renderMode="lite" />))

    expect(chatWiring.inputProps?.queueWhileRunning).toBe(true)
    const onSend = chatWiring.inputProps?.onSend as (
      message: unknown,
      options?: unknown,
    ) => Promise<unknown>
    await act(async () => {
      await onSend("排队这条", { model: "m" })
    })

    expect(chatWiring.send).toHaveBeenCalledWith(
      "排队这条",
      "executing",
      undefined,
      expect.objectContaining({ model: "m", queueWhenRunning: true }),
    )
  })

  it("空队列不占位", () => {
    chatQueue.snapshot = {
      session_id: "queue-session",
      revision: 4,
      paused: false,
      pause_reason: null,
      items: [],
    }

    fakeSession("queue-session")
    act(() => root.render(<ChatView sessionId="queue-session" renderMode="lite" />))

    expect(container.textContent).not.toContain("待执行")
    // 上面没面板时输入框要守住原来四个圆角，不能无缘无故缺了上两角。
    expect(chatWiring.inputProps?.mergesWithPanelAbove).toBe(false)
  })
})

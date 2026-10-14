// @vitest-environment jsdom

import {
  StrictMode,
  act,
  createElement,
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react"
import type { ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import type { ResultFeedback } from "@blade-hq/agent-client/internal"
import type { ChatViewCustomization } from "../../src/chat/customization"

// MessageList 挂载时会经会话实例（AgentSession.loadTurnIndex）拉一次消息导航目录（右侧刻度轨的条目就是它）。
// 默认目录为空——刻度轨不渲染，只关心消息区的用例不用管它；要覆盖刻度轨的用例
// 往 turnIndexSource.items 里塞条目。
const turnIndexSource = {
  items: [] as Array<{ entryId: string; preview: string }>,
  calls: 0,
}

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  })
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

const virtualState = vi.hoisted(() => ({
  indexes: [] as number[],
  scrollToIndex: vi.fn(),
  getOffsetForIndex: vi.fn(),
  measureElement: vi.fn(),
  requireScrollElement: false,
}))

// 虚拟列表由宿主经 ChatEnvironment 注入：这里注入一个只挂 virtualState.indexes 指定行的桩。
function useVirtualizerStub(options: ChatVirtualizerOptions): ChatVirtualizer {
  const optionsRef = useRef(options)
  optionsRef.current = options
  return useMemo(() => ({
    getVirtualItems: () => {
      const current = optionsRef.current
      return virtualState.indexes
        .filter((index) => index < current.count)
        .map((index) => ({
          key: index,
          index,
          start: index * current.estimateSize(index),
          end: (index + 1) * current.estimateSize(index),
          size: current.estimateSize(index),
          lane: 0,
        }))
    },
    getTotalSize: () => {
      const current = optionsRef.current
      return Array.from(
        { length: current.count },
        (_, index) => current.estimateSize(index),
      ).reduce((total, size) => total + size, 0)
    },
    scrollToIndex: (...args: Parameters<typeof virtualState.scrollToIndex>) => {
      const current = optionsRef.current
      if (!virtualState.requireScrollElement || current.getScrollElement()) {
        virtualState.scrollToIndex(...args)
      }
    },
    getOffsetForIndex: (index: number, align = "start") => {
      const current = optionsRef.current
      return (
        virtualState.getOffsetForIndex(index, align) ??
        ([index * current.estimateSize(index), align] as const)
      )
    },
    measureElement: (...args: unknown[]) => virtualState.measureElement(...args),
  }), []) as unknown as ChatVirtualizer
}

vi.mock("use-stick-to-bottom", () => {
  const contextValue = {
    isAtBottom: true,
    state: { isAtBottom: true },
    scrollToBottom: vi.fn(),
    stopScroll: vi.fn(),
  }
  const StickContext = createContext(contextValue)
  type ContextRef = {
    current: null | (typeof contextValue & { scrollRef: { current: HTMLDivElement | null } })
  }
  const StickToBottom = Object.assign(
    ({ children, contextRef }: { children: ReactNode; contextRef?: ContextRef }) => {
      const scrollRef = useRef<HTMLDivElement>(null)
      useLayoutEffect(() => {
        if (contextRef) contextRef.current = { ...contextValue, scrollRef }
      }, [contextRef])
      return createElement(
        StickContext.Provider,
        { value: contextValue },
        createElement("div", { ref: scrollRef, "data-test-scroll-container": "true" }, children),
      )
    },
    {
      Content: ({ children }: { children: ReactNode }) =>
        createElement("div", { "data-test-scroll-content": "true" }, children),
    },
  )
  return {
    StickToBottom,
    useStickToBottomContext: () => useContext(StickContext),
  }
})

vi.mock("../../src/chat/plan/PlanSummaryCard", () => ({
  PlanSummaryCard: ({ messages, onConfirmPlan, isHistorical }: {
    messages: ChatMessage[]
    onConfirmPlan?: unknown
    isHistorical?: boolean
  }) => <div
    data-plan-card="true"
    data-plan-message-ids={messages.map((item) => item.entry_id).join(",")}
    data-confirmable={Boolean(onConfirmPlan)}
    data-historical={Boolean(isHistorical)}
  >规划摘要</div>,
}))

import { MessageList, isReasoningRevealingForMessage } from "../../src/chat/MessageList"
import type { ChatVirtualizer, ChatVirtualizerOptions } from "../../src/chat/runtime/environment"
import {
  type FakeSession,
  registerFakeSession,
  resetTestEnvironment,
  setTestEnvironment,
  ChatTestProviders,
} from "./test-harness"
import { NEW_TURN_SCROLL_DURATION_MS } from "../../src/chat/scroll-anchor"
import * as messageListBlocksModule from "../../src/chat/message-list-blocks"

// 跨页定位是会话实例（AgentSession.locateEntry）的动作：测试里登记一个带 spy 的假会话，
// 才能断言"点已加载的发言一次请求都不发""点窗口外的发言只发一次"。
const locateHistoryWindow = vi.fn<(sessionId: string, entryId: string) => Promise<boolean>>()
const fakeSessions = new Map<string, FakeSession>()

function fakeSession(sessionId: string): FakeSession {
  let fake = fakeSessions.get(sessionId)
  if (!fake) {
    fake = registerFakeSession(sessionId, {}, {
      locateEntry: (entryId: string) => locateHistoryWindow(sessionId, entryId),
      cancelPendingLocate: () => {},
      loadTurnIndex: async () => {
        turnIndexSource.calls += 1
        return turnIndexSource.items
      },
    })
    fakeSessions.set(sessionId, fake)
  }
  return fake
}

/** 会话的流式状态由 AgentSession 维护；测试直接改假会话的状态。 */
function setStreaming(sessionId: string, isStreaming: boolean) {
  fakeSession(sessionId).update({ isStreaming })
}

class FakeIntersectionObserver implements IntersectionObserver {
  static instances: FakeIntersectionObserver[] = []

  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly scrollMargin = "0px"
  readonly thresholds: readonly number[]
  readonly observed = new Set<Element>()
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback
    this.root = options?.root ?? null
    this.rootMargin = options?.rootMargin ?? "0px"
    this.thresholds = [typeof options?.threshold === "number" ? options.threshold : 0]
    FakeIntersectionObserver.instances.push(this)
  }

  observe(target: Element) {
    this.observed.add(target)
  }

  unobserve(target: Element) {
    this.observed.delete(target)
  }

  disconnect() {
    this.observed.clear()
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  trigger(targets: Element[]) {
    this.callback(
      targets.map(
        (target) =>
          ({
            target,
            isIntersecting: true,
            intersectionRatio: 1,
          }) as IntersectionObserverEntry,
      ),
      this,
    )
  }
}

class FakeResizeObserver implements ResizeObserver {
  static instances: FakeResizeObserver[] = []

  readonly observed = new Set<Element>()
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.observed.add(target)
  }

  unobserve(target: Element) {
    this.observed.delete(target)
  }

  disconnect() {
    this.observed.clear()
  }

  trigger(targets: Element[]) {
    this.callback(
      targets.map((target) => ({ target }) as ResizeObserverEntry),
      this,
    )
  }
}

function rect(top: number, bottom: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom,
    left: 0,
    right: 748,
    width: 748,
    height: bottom - top,
    toJSON: () => ({}),
  }
}

function message(
  role: ChatMessage["role"],
  entryId: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    role,
    content: entryId,
    entry_id: entryId,
    status: "completed",
    loop_name: "root",
    ...extra,
  }
}

function completeTurns(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => [
    message("user", `user-${index + 1}`),
    message("assistant", `assistant-${index + 1}`),
  ]).flat()
}

/** 目录桩：条目 id 就是用户发言的 entry id，与 MessageList 的目录口径一致。 */
function turnIndexFrom(messages: ChatMessage[]) {
  return messages
    .filter((item) => item.role === "user" && item.entry_id)
    .map((item) => ({ entryId: item.entry_id as string, preview: String(item.content) }))
}

/** 刻度轨上的导航刻度；定位失败时的"重试"按钮不在其中。 */
function railMarkers(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("nav button[data-nav-id]"))
}

/** 目录桩是异步的：等它落地并提交一次，刻度轨才会有条目。 */
async function flushAsyncWork() {
  await act(async () => {})
}

const customization: ChatViewCustomization = {
  components: {
    UserMessage: ({ message: item }) => (
      <div data-user-view="true">{String(item.content)}</div>
    ),
    AssistantTurn: ({ messages }) => (
      <div data-assistant-view="true">
        {messages.map((item) => String(item.content)).join("|")}
      </div>
    ),
    ErrorMessage: ({ message: item }) => (
      <div data-error-view="true">{String(item.content)}</div>
    ),
  },
}

function renderMessageList(
  messages: ChatMessage[],
  props: Record<string, unknown> = {},
  { strict = false }: { strict?: boolean } = {},
) {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const render = (nextMessages = messages, nextProps = props) => {
    const element = (
      <MessageList
        sessionId="message-list-test"
        messages={nextMessages}
        customization={customization}
        {...nextProps}
      />
    )
    act(() => {
      const wrapped = <ChatTestProviders>{element}</ChatTestProviders>
      root.render(strict ? <StrictMode>{wrapped}</StrictMode> : wrapped)
    })
  }
  render()
  return { container, root, render }
}

let mountedRoots: Array<{ root: Root; container: HTMLElement }> = []

beforeEach(() => {
  vi.useFakeTimers()
  turnIndexSource.items = []
  turnIndexSource.calls = 0
  locateHistoryWindow.mockReset()
  // 默认按"定位失败"收尾：漏改的用例不会悄悄走到真实 store 动作上打网络。
  locateHistoryWindow.mockResolvedValue(false)
  fakeSession("message-list-test")
  setTestEnvironment({ useVirtualizer: useVirtualizerStub })
  virtualState.indexes = []
  virtualState.scrollToIndex.mockReset()
  virtualState.getOffsetForIndex.mockReset()
  virtualState.measureElement.mockReset()
  virtualState.requireScrollElement = false
  FakeIntersectionObserver.instances = []
  FakeResizeObserver.instances = []
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
  vi.stubGlobal("ResizeObserver", FakeResizeObserver)
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
    window.setTimeout(() => callback(performance.now()), 0),
  )
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((handle) =>
    window.clearTimeout(handle),
  )
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    value(options: ScrollToOptions) {
      if (typeof options.top === "number") this.scrollTop = options.top
    },
  })
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  })
})

afterEach(() => {
  for (const item of mountedRoots) {
    act(() => item.root.unmount())
    item.container.remove()
  }
  mountedRoots = []
  for (const fake of fakeSessions.values()) fake.dispose()
  fakeSessions.clear()
  resetTestEnvironment()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("MessageList hybrid rendering", () => {
  it("生成状态跟随会话流式权威且不保留空节点", () => {
    const messages = [message("user", "streaming-user")]
    act(() => setStreaming("message-list-test", true))
    const view = renderMessageList(messages)
    mountedRoots.push(view)

    const preparing = view.container.querySelector("output")
    expect(preparing?.textContent).toBe("正在准备可用工具…")
    expect(view.container.querySelectorAll("output")).toHaveLength(1)

    view.render([...messages, message("assistant", "streaming-response")])
    const status = view.container.querySelector("output")
    expect(status?.textContent).toBe("正在生成回复")
    expect(status?.parentElement).toBe(view.container.firstElementChild)

    act(() => setStreaming("message-list-test", false))
    expect(view.container.querySelector("output")).toBeNull()
  })

  it("常规模式不展示上下文注入卡片", () => {
    const view = renderMessageList([
      message("assistant", "context-1", {
        kind: "context",
        context: {
          context_kind: "agent-instructions",
          context_key: "baseline",
          context_name: "agent-instructions",
          context_order: 100,
          context_action: "published",
          context_revision: "sha256:1",
          sources: [],
        },
      }),
      message("assistant", "assistant-1", { content: "正常回复" }),
    ])
    mountedRoots.push(view)

    expect(view.container.textContent).toContain("正常回复")
    expect(view.container.textContent).not.toContain(
      "这些说明会帮助智能体理解当前项目和工作要求。",
    )
  })

  it("旧轮次只读回显已保存评分", () => {
    const feedback: ResultFeedback = {
      session_id: "message-list-test",
      assistant_entry_id: "assistant-old",
      surface: "chat",
      project_id: null,
      helpful: false,
      reason: "incomplete",
      created_at: "2026-08-12T00:00:00Z",
      updated_at: "2026-08-12T00:01:00Z",
    }
    const { container, root } = renderMessageList(
      [message("assistant", "assistant-old"), message("user", "user-new")],
      { resultFeedbackByEntry: new Map([["assistant-old", feedback]]) },
    )
    mountedRoots.push({ root, container })

    expect(container.textContent).toContain("你对此轮结果的评价：没帮助")
    expect(container.textContent).toContain("内容不完整")
    expect(container.textContent).not.toContain("目前的整体结果有帮助吗？")
  })

  it("只挂载虚拟器返回的稳定前缀，并永久挂载常驻尾部", () => {
    virtualState.indexes = [0]
    const view = renderMessageList(completeTurns(10))
    mountedRoots.push(view)

    expect(view.container.textContent).toContain("user-1")
    expect(
      Array.from(view.container.querySelectorAll("[data-assistant-view='true']")).some(
        (element) => element.textContent === "assistant-1",
      ),
    ).toBe(false)
    expect(
      Array.from(view.container.querySelectorAll("[data-user-view='true']")).some(
        (element) => element.textContent === "user-2",
      ),
    ).toBe(false)
    expect(view.container.textContent).toContain("assistant-3")
    expect(view.container.textContent).toContain("assistant-10")
    expect(view.container.querySelector("[data-virtual-prefix='true']")).not.toBeNull()
  })

  it("虚拟前缀与常驻尾部调用同一业务 renderer，并使用全局 nextBlock", () => {
    virtualState.indexes = [0, 1, 2, 3, 4, 5]
    const messages = completeTurns(10)
    messages.splice(
      2,
      0,
      message("assistant", "planning-exit-1", {
        kind: "mode_change",
        content: JSON.stringify({ from: "planning", to: "executing" }),
      }),
    )
    messages.splice(
      messages.findIndex((item) => item.entry_id === "user-10"),
      0,
      message("assistant", "planning-exit-2", {
        kind: "mode_change",
        content: JSON.stringify({ from: "planning", to: "executing" }),
      }),
    )
    const view = renderMessageList(messages, {
      sessionStatus: "waiting_for_input",
      onConfirmPlan: vi.fn(),
    })
    mountedRoots.push(view)

    const assistantViews = view.container.querySelectorAll("[data-assistant-view='true']")
    expect(assistantViews).toHaveLength(10)
    expect(assistantViews[0].tagName).toBe(assistantViews[2].tagName)
    expect(view.container.querySelectorAll("[data-plan-card='true']")).toHaveLength(2)
  })

  it("多轮规划的历史摘要保留原计划，且只有最新计划可确认", () => {
    const modeChange = (entryId: string, from: string, to: string) => message("tool", entryId, {
      kind: "mode_change",
      content: JSON.stringify({ from, to }),
    })
    const view = renderMessageList([
      modeChange("enter-1", "executing", "planning"),
      message("assistant", "plan-1"),
      modeChange("exit-1", "planning", "executing"),
      message("user", "revise"),
      modeChange("enter-2", "executing", "planning"),
      message("assistant", "plan-2"),
      modeChange("exit-2", "planning", "executing"),
    ], {
      sessionStatus: "waiting_for_input",
      onConfirmPlan: vi.fn(),
    })
    mountedRoots.push(view)

    const cards = view.container.querySelectorAll<HTMLElement>("[data-plan-card='true']")
    expect(cards).toHaveLength(2)
    expect(cards[0].dataset.planMessageIds).toContain("plan-1")
    expect(cards[0].dataset.planMessageIds).not.toContain("plan-2")
    expect(cards[0].dataset.historical).toBe("true")
    expect(cards[0].dataset.confirmable).toBe("false")
    expect(cards[1].dataset.planMessageIds).toContain("plan-2")
    expect(cards[1].dataset.confirmable).toBe("true")
  })

  it("同一规划模式内再次提交时也隔离前后两版计划", () => {
    const exitPlan = (entryId: string) => message("assistant", entryId, {
      tool_calls: [{ id: `${entryId}-tool`, name: "ExitPlanMode", arguments: "{}", status: "done" }],
    })
    const view = renderMessageList([
      message("tool", "enter", {
        kind: "mode_change",
        content: JSON.stringify({ from: "executing", to: "planning" }),
      }),
      message("assistant", "skill-context", {
        tool_calls: [{ id: "skill-tool", name: "ReadSkill", arguments: '{"skill":"设计"}', status: "done" }],
      }),
      exitPlan("plan-original"),
      message("user", "revision-request"),
      exitPlan("plan-revised"),
    ], {
      sessionStatus: "waiting_for_input",
      onConfirmPlan: vi.fn(),
    })
    mountedRoots.push(view)

    const cards = view.container.querySelectorAll<HTMLElement>("[data-plan-card='true']")
    expect(cards).toHaveLength(2)
    expect(cards[0].dataset.planMessageIds).toContain("plan-original")
    expect(cards[0].dataset.planMessageIds).not.toContain("plan-revised")
    expect(cards[1].dataset.planMessageIds).toContain("plan-revised")
    expect(cards[1].dataset.planMessageIds).toContain("skill-context")
    expect(cards[0].dataset.confirmable).toBe("false")
    expect(cards[1].dataset.confirmable).toBe("true")
  })

  it("深链 ?turn= 指向后续 assistant entry 时先按全局 blockIndex 粗定位", () => {
    virtualState.indexes = [0]
    const messages = completeTurns(10)
    messages.splice(2, 0, message("assistant", "assistant-1-followup"))
    const view = renderMessageList(messages, { scrollToEntryKey: "assistant-1-followup" })
    mountedRoots.push(view)

    // 深链要跳的发言落在虚拟前缀里：先按全局 blockIndex 粗定位，再把那一行挂出来。
    // 刻度轨点击是另一条路径（目录 + 跨页定位），不在这里。
    expect(virtualState.scrollToIndex).toHaveBeenCalledWith(1, { align: "start" })
  })

  it("滚动元素后挂载时仍能粗定位虚拟前缀锚点", () => {
    virtualState.indexes = [0]
    virtualState.requireScrollElement = true
    const view = renderMessageList(completeTurns(10), { scrollToEntryKey: "assistant-1" })
    mountedRoots.push(view)

    expect(virtualState.scrollToIndex).toHaveBeenCalledWith(1, { align: "start" })
  })

  it("StrictMode 挂载后仍执行跳到会话开头", () => {
    const view = renderMessageList(completeTurns(2), { scrollToStartKey: "start-1" }, { strict: true })
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector<HTMLElement>("[data-test-scroll-container]")!
    scrollContainer.scrollTop = 200

    act(() => vi.advanceTimersByTime(100))

    expect(scrollContainer.scrollTop).toBe(0)
  })

  it("StrictMode 挂载后仍定位历史 entry", () => {
    const view = renderMessageList(
      completeTurns(2),
      { scrollToEntryKey: "assistant-1" },
      { strict: true },
    )
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector<HTMLElement>("[data-test-scroll-container]")!
    const target = view.container.querySelector<HTMLElement>("[data-entry-id='assistant-1']")!
    scrollContainer.scrollTop = 100
    vi.spyOn(target, "getBoundingClientRect").mockImplementation(() => ({
      top: 400 - scrollContainer.scrollTop,
      bottom: 500 - scrollContainer.scrollTop,
    } as DOMRect))

    act(() => vi.advanceTimersByTime(1500))

    expect(scrollContainer.scrollTop).toBe(376)
  })

  it("父级自定义 gap 不与行间距叠加，虚拟行继承同一 gap", () => {
    virtualState.indexes = [0]
    const view = renderMessageList(completeTurns(10), {
      customization: {
        ...customization,
        classNames: { messageListInner: "gap-[17px]" },
      },
    })
    mountedRoots.push(view)

    const inner = view.container.querySelector(".gap-\\[17px\\]") as HTMLElement
    const virtualPrefix = inner.querySelector("[data-virtual-prefix='true']") as HTMLElement
    const virtualRow = virtualPrefix.querySelector("[data-global-block-index]") as HTMLElement
    const residentRow = Array.from(
      inner.querySelectorAll<HTMLElement>("[data-global-block-index]"),
    ).find((element) => element.parentElement !== virtualPrefix)

    expect(inner.classList.contains("gap-9")).toBe(true)
    expect(virtualPrefix.style.rowGap).toBe("inherit")
    expect(virtualRow.style.paddingBottom).toBe("")
    expect(virtualRow.style.rowGap).toBe("inherit")
    expect(virtualRow.lastElementChild?.getAttribute("aria-hidden")).toBe("true")
    expect(residentRow?.style.paddingBottom).toBe("")
  })

  it("流式完成后的业务 DOM 与直接加载历史完成态一致", () => {
    const streamingSessionId = "message-list-streaming"
    const historySessionId = "message-list-history"
    const streamingMessages = [
      message("user", "user-final"),
      message("assistant", "assistant-final", { status: "streaming" }),
    ]
    const completedMessages = streamingMessages.map((item) => ({
      ...item,
      status: "completed" as const,
    }))
    act(() => setStreaming(streamingSessionId, true))
    const streamingView = renderMessageList(streamingMessages, {
      sessionId: streamingSessionId,
    })
    mountedRoots.push(streamingView)

    act(() => setStreaming(streamingSessionId, false))
    streamingView.render(completedMessages, { sessionId: streamingSessionId })
    const streamingBusinessDom = Array.from(
      streamingView.container.querySelectorAll(
        "[data-user-view='true'], [data-assistant-view='true']",
      ),
      (element) => element.outerHTML,
    )

    act(() => setStreaming(historySessionId, false))
    const historyView = renderMessageList(completedMessages, { sessionId: historySessionId })
    mountedRoots.push(historyView)
    const historyBusinessDom = Array.from(
      historyView.container.querySelectorAll(
        "[data-user-view='true'], [data-assistant-view='true']",
      ),
      (element) => element.outerHTML,
    )

    expect(streamingBusinessDom).toEqual(historyBusinessDom)
  })
})

describe("MessageList 打字机式显示节流", () => {
  it("思考文字播完后仍显示正在思考，正文开始后才显示已思考", () => {
    virtualState.indexes = [0]
    const thinking = message("assistant", "thinking-1", {
      content: "",
      reasoning: "先分析",
      status: "streaming",
    })
    const onRevealingChange = vi.fn()
    const props = { customization: undefined, isStreaming: true, onRevealingChange }
    const view = renderMessageList([thinking], props)
    mountedRoots.push(view)

    // 首批思考文字立即显示完，但模型还在思考，不能提前切到完成态。
    expect(view.container.textContent).toContain("正在思考")

    const moreThinking = { ...thinking, reasoning: "先分析，再检查相关数据" }
    view.render([moreThinking], props)
    act(() => vi.advanceTimersByTime(3000))
    expect(onRevealingChange).toHaveBeenLastCalledWith(false)
    expect(view.container.textContent).toContain("正在思考")

    view.render([{ ...moreThinking, content: "开始回答" }], props)
    expect(view.container.textContent).toContain("已思考")
    expect(view.container.textContent).not.toContain("正在思考")
  })

  it("正文或工具调用开始后只看思考文字是否播完", () => {
    const thinking = message("assistant", "thinking-1", {
      content: "",
      reasoning: "先分析",
      status: "streaming",
    })
    const toolCall = { id: "tool-1", name: "Bash", arguments: "{}", status: "pending" as const }

    expect(isReasoningRevealingForMessage(thinking, false)).toBe(true)
    expect(isReasoningRevealingForMessage({ ...thinking, content: "开始回答" }, false)).toBe(false)
    expect(isReasoningRevealingForMessage({ ...thinking, tool_calls: [toolCall] }, false)).toBe(false)
    expect(isReasoningRevealingForMessage({ ...thinking, content: "开始回答" }, true)).toBe(true)
    // 空数组正文也算正文还没开始
    expect(isReasoningRevealingForMessage({ ...thinking, content: [] }, false)).toBe(true)
    // 用户点了停止：立刻显示已思考
    expect(isReasoningRevealingForMessage(thinking, true, true)).toBe(false)
  })

  it("流式期间内容先截断显示，随后按估算速度逐步追平", () => {
    const view = renderMessageList([
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)
    expect(view.container.textContent).toContain("第")

    act(() => {
      view.render([
        message("assistant", "a1", { content: "第一段很长的回复内容", status: "streaming" }),
      ])
    })
    // 立即渲染出来的还是截断版本——不管这批到达多少字，界面不会一次性
    // 整段贴出来。
    expect(view.container.textContent).not.toContain("第一段很长的回复内容")

    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(view.container.textContent).toContain("第一段很长的回复内容")
  })

  it("正常说完不会强制贴平，但会自然追平到完整内容", () => {
    const view = renderMessageList([
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)

    act(() => {
      view.render([
        message("assistant", "a1", { content: "第一段很长的回复内容", status: "completed" }),
      ])
    })
    expect(view.container.textContent).not.toContain("第一段很长的回复内容")

    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(view.container.textContent).toContain("第一段很长的回复内容")
  })

  it("isStopping 变为 true 时立即整段显示已到达内容", () => {
    const view = renderMessageList([
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)

    act(() => {
      view.render([
        message("assistant", "a1", { content: "第一段很长的回复内容", status: "streaming" }),
      ])
    })
    expect(view.container.textContent).not.toContain("第一段很长的回复内容")

    act(() => {
      view.render(
        [message("assistant", "a1", { content: "第一段很长的回复内容", status: "streaming" })],
        { isStopping: true },
      )
    })
    expect(view.container.textContent).toContain("第一段很长的回复内容")
  })

  it("isReplay 为 true 时永远整段显示，不会被打字机式节流截断", () => {
    const view = renderMessageList(
      [message("assistant", "a1", { content: "第", status: "streaming" })],
      { isReplay: true },
    )
    mountedRoots.push(view)

    act(() => {
      view.render(
        [message("assistant", "a1", { content: "第一段很长的回复内容", status: "streaming" })],
        { isReplay: true },
      )
    })
    // 回放期间即使内容在增长也不进入播放路径，直接整段显示。
    expect(view.container.textContent).toContain("第一段很长的回复内容")
  })

  it("子 loop 的助手消息不会被误当成当前主时间线的最新消息", () => {
    const view = renderMessageList([
      message("assistant", "root-1", { content: "根消息", status: "streaming" }),
      message("assistant", "child-1", {
        content: "子任务消息",
        status: "streaming",
        loop_name: "child",
      }),
    ])
    mountedRoots.push(view)
    // 只有 root loop 的消息会走 buildMessageListBlocks 的主时间线；子 loop
    // 的消息不在这里渲染，选节流目标时也不该选中它。
    expect(view.container.textContent).toContain("根消息")
  })
})

describe("MessageList active turn observer", () => {
  it("顶部 sentinel 持续相交时只发起一次旧页请求", () => {
    const onLoadOlder = vi.fn<(beforeCommit?: () => void) => Promise<boolean>>(
      () => new Promise<boolean>(() => {}),
    )
    const view = renderMessageList(completeTurns(2), { onLoadOlder })
    mountedRoots.push(view)
    const sentinel = view.container.querySelector("[data-history-sentinel]")
    const observer = FakeIntersectionObserver.instances.find(
      (item) => item.rootMargin === "160px 0px 0px",
    )

    expect(sentinel).not.toBeNull()
    expect(observer).toBeDefined()
    act(() => {
      observer?.trigger([sentinel as Element])
      observer?.trigger([sentinel as Element])
    })

    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(onLoadOlder.mock.calls[0]?.[0]).toEqual(expect.any(Function))
  })

  it("连续滚动时保持 15% 语义，并在虚拟项卸载时注销旧元素", async () => {
    virtualState.indexes = [0, 1, 2, 3]
    // 刻度轨条目是服务端目录里的用户发言 entry id，而视口测量给出的是助手轮的
    // anchorId：高亮要对得上，靠的是把后者换算成它所属的那条发言。
    const messages = completeTurns(10)
    turnIndexSource.items = turnIndexFrom(messages)
    const positions = new Map([
      ["chat-turn-1", rect(-400, 700)],
      ["chat-turn-2", rect(210, 900)],
    ])
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 1000)
      const turnId = this.dataset.turnId
      return (turnId && positions.get(turnId)) || rect(2000, 2100)
    })

    const view = renderMessageList(messages)
    mountedRoots.push(view)
    await flushAsyncWork()
    act(() => vi.runAllTimers())
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 1000 })
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 5000 })
    const observer = FakeIntersectionObserver.instances.at(-1)
    const turn1 = view.container.querySelector("[data-turn-id='chat-turn-1']") as HTMLElement
    const turn2 = view.container.querySelector("[data-turn-id='chat-turn-2']") as HTMLElement
    expect(observer).toBeDefined()

    act(() => {
      observer?.trigger([turn1, turn2])
      vi.runAllTimers()
    })
    let buttons = view.container.querySelectorAll("nav button")
    expect(buttons[1].getAttribute("aria-current")).toBe("true")

    positions.set("chat-turn-1", rect(80, 1180))
    positions.set("chat-turn-2", rect(620, 1320))
    act(() => {
      scrollContainer.dispatchEvent(new Event("scroll"))
      vi.runAllTimers()
    })
    buttons = view.container.querySelectorAll("nav button")
    expect(Array.from(buttons, (button) => button.getAttribute("aria-current"))).toEqual([
      "true",
      ...Array.from({ length: 9 }, () => null),
    ])

    virtualState.indexes = [0, 2, 3]
    view.render()
    act(() => vi.runAllTimers())
    expect(observer?.observed.has(turn1)).toBe(false)
    expect(observer?.observed.has(turn2)).toBe(true)
  })

  it("流式思考字数增长时不重复测量整段历史", () => {
    virtualState.indexes = [0, 1, 2, 3]
    const sessionId = "message-list-thinking-measure"
    const initialMessages = completeTurns(10)
    initialMessages[initialMessages.length - 1] = message("assistant", "assistant-10", {
      reasoning: "正在分析",
      status: "streaming",
    })
    act(() => setStreaming(sessionId, true))
    const measureSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(rect(0, 100))

    const view = renderMessageList(initialMessages, { sessionId })
    mountedRoots.push(view)
    act(() => vi.runAllTimers())
    measureSpy.mockClear()

    const nextMessages = [...initialMessages]
    nextMessages[nextMessages.length - 1] = {
      ...nextMessages[nextMessages.length - 1],
      reasoning: "正在分析中",
    }
    view.render(nextMessages, { sessionId })
    // React 对虚拟行 ref 的正常重绑发生在同步 render 内；这里关心的是字数变化后
    // 是否又额外安排了全局位置测量和尾部 spacer 测量。
    measureSpy.mockClear()
    act(() => vi.runAllTimers())

    expect(measureSpy).not.toHaveBeenCalled()
  })

  it("首段思考出现和行高度真实变化时维护尾部空白", () => {
    const sessionId = "message-list-thinking-resize"
    const initialMessages = [
      message("user", "local-user-thinking"),
      message("assistant", "assistant-thinking", { status: "streaming" }),
    ]
    act(() => setStreaming(sessionId, true))
    const measureSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(rect(0, 100))

    const view = renderMessageList(initialMessages, { sessionId })
    mountedRoots.push(view)
    act(() => vi.runAllTimers())

    const nextMessages = [...initialMessages]
    nextMessages[1] = { ...nextMessages[1], reasoning: "开始分析" }
    view.render(nextMessages, { sessionId })
    measureSpy.mockClear()
    act(() => vi.runAllTimers())
    expect(measureSpy).toHaveBeenCalled()

    const row = view.container.querySelector("[data-block-id]") as HTMLElement
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    const resizeObserver = FakeResizeObserver.instances.at(-1)
    expect(resizeObserver?.observed.has(row)).toBe(true)

    measureSpy.mockClear()
    act(() => {
      resizeObserver?.trigger([row])
      vi.runAllTimers()
    })
    expect(measureSpy.mock.contexts).toContain(spacer)
  })
})

describe("MessageList 新发言滚动", () => {
  const ANCHORED_SCROLL_TOP = 976

  /** 让新发言停在容器下方 1000px 处，并按 16ms 一帧推进 rAF 以观察动画中间态。 */
  function setupNewUserMessage({ strict = false }: { strict?: boolean } = {}) {
    virtualState.indexes = []
    // fake timers 不接管 performance.now，动画时钟要自己跟着帧走。
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const view = renderMessageList(
      [...completeTurns(3), message("user", "local-user-1")],
      {},
      { strict },
    )
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 3000 })
    return { scrollContainer, view }
  }

  it("逐帧把新发言滚到顶部，而不是一次跳到位", () => {
    const { scrollContainer } = setupNewUserMessage()

    act(() => vi.advanceTimersByTime(16))
    expect(scrollContainer.scrollTop).toBe(0)

    act(() => vi.advanceTimersByTime(16))
    const firstFrame = scrollContainer.scrollTop
    expect(firstFrame).toBeGreaterThan(0)
    expect(firstFrame).toBeLessThan(ANCHORED_SCROLL_TOP)

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 32))
    expect(Math.round(scrollContainer.scrollTop)).toBe(ANCHORED_SCROLL_TOP)
  })

  it("StrictMode 重放 effect 后仍会滚到新发言", () => {
    const { scrollContainer } = setupNewUserMessage({ strict: true })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    expect(Math.round(scrollContainer.scrollTop)).toBe(ANCHORED_SCROLL_TOP)
  })

  it("用户中途自己滚动时立刻停下动画", () => {
    const { scrollContainer } = setupNewUserMessage()

    act(() => vi.advanceTimersByTime(32))
    const interrupted = scrollContainer.scrollTop
    expect(interrupted).toBeGreaterThan(0)

    act(() => {
      scrollContainer.dispatchEvent(new Event("wheel"))
      vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 32)
    })
    expect(scrollContainer.scrollTop).toBe(interrupted)
  })

  it("用户拖滚动条或键盘翻页时也让位", () => {
    const { scrollContainer } = setupNewUserMessage()

    act(() => vi.advanceTimersByTime(32))
    expect(scrollContainer.scrollTop).toBeGreaterThan(0)

    // 拖滚动条和键盘滚动都不发 wheel/touchstart，只体现为 scrollTop 被改动。
    scrollContainer.scrollTop = 200
    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 32))
    expect(scrollContainer.scrollTop).toBe(200)
  })

  it("顶置动画进行到一半时锚点因虚拟列表重新估算大幅挪动——重新起算缓动，不在一帧内瞬间跳变", () => {
    // 回归用例：真实长会话里，锚点上方一段历史行原本用 estimateSize 估算高度
    // 占位，顶置把新发言滚到视口顶部附近时这些行第一次落进 overscan 被真实
    // 挂载测量，估算被修正，锚点在文档里的绝对位置随之大幅挪动。旧代码里
    // animateNewTurnScroll 每帧只重新算 targetScrollTop，却始终拿动画最初的
    // fromScrollTop/startedAt 去套缓出曲线——一旦这次挪动发生在动画快结束、
    // 缓出曲线进度已经接近 1 的时候，几乎不再对新增的距离做平滑，表现就是
    // 一帧内直接瞬间跳变（跟用户观察到的"抖着抖着直接弹下来"是同一路径）。
    virtualState.indexes = []
    let frameClock = 0
    let anchorAbsoluteTop = 1000
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(anchorAbsoluteTop - scrollTop, anchorAbsoluteTop + 100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const view = renderMessageList([...completeTurns(3), message("user", "local-user-1")], {}, {})
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 3000 })

    // 跑到动画接近尾声：缓出曲线进度已经很高，几乎贴平原目标（976）。
    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS - 32))
    const beforeRetarget = scrollContainer.scrollTop
    expect(beforeRetarget).toBeGreaterThan(800)

    // 锚点绝对位置大幅下移，新目标比原目标多出约 2000px。
    anchorAbsoluteTop = 3000

    act(() => vi.advanceTimersByTime(16))
    const singleFrameJump = Math.abs(scrollContainer.scrollTop - beforeRetarget)
    // 没有重新起算：这一帧几乎会把新增的 2000px 距离直接吃掉。
    // 重新起算后，这一帧只应该走完新一轮缓动曲线最初一小段。
    expect(singleFrameJump).toBeLessThan(400)

    // 继续推进，最终仍应平滑地落到新目标位置。
    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 32))
    expect(Math.round(scrollContainer.scrollTop)).toBe(2976)
  })

  it("空白还没收完（仍在撑住）期间，拖动滚动条也要立刻让位，不用等空白收完", () => {
    // 回归用例：旧代码只在 animateNewTurnScroll 那次一次性跳转动画里挂了
    // wheel/touchstart 的让位监听，动画一结束就没人再听用户的手动滚动了；
    // 只要 spacer 还没收完（回复还没长到填满一屏），updateNewTurnSpacer 会在
    // 打字机节流的每一帧把 scrollTop 强制纠正回锚点位置，用户拖滚动条这种
    // 不发 wheel/touchstart、只体现为 scrollTop 被改动的操作，在"动画已结束
    // 但空白还没收完"这段窗口期完全没有退出通道——观感就是"生成到一定
    // 程度之前拖不动滚动条"。这里刻意把 scrollHeight 钉死在一个常量（不像
    // "打字机式显示节流逐帧推进时"那个用例那样让它随时间增长），确保空白
    // 全程不会自然收完——排除掉"空白收完后释放"那条已有防护，只验证这条
    // 新增的"手动滚动随时能让位"防护本身。
    virtualState.indexes = []
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const longReply = "回".repeat(400)
    const view = renderMessageList([
      ...completeTurns(3),
      message("user", "local-user-1"),
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)
    act(() => setStreaming("message-list-test", true))
    act(() => {
      view.render([
        ...completeTurns(3),
        message("user", "local-user-1"),
        message("assistant", "a1", { content: longReply, status: "streaming" }),
      ])
    })

    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    // 固定不变——spacer 全程保持正数（976 + 800 - 1200 = 576），不会自然
    // 收完，排除掉"空白收完后释放"这条已有路径的干扰。
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 1200 })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)
    expect(scrollContainer.scrollTop).toBe(ANCHORED_SCROLL_TOP)

    // 拖滚动条：不发 wheel/touchstart，只体现为 scrollTop 被改动 + 原生
    // scroll 事件。
    scrollContainer.scrollTop = 200
    act(() => scrollContainer.dispatchEvent(new Event("scroll")))

    // 回复还在继续生成（打字机节流还在逐帧追赶），但顶置应该已经让位——
    // 后续的纠正调度不应该把用户刚才拖到的位置纠正回去。
    for (let i = 0; i < 5; i += 1) {
      act(() => vi.advanceTimersByTime(300))
      expect(scrollContainer.scrollTop).toBe(200)
    }
  })

  it("用户关闭动效时直接落位", () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media }))
    const { scrollContainer } = setupNewUserMessage()

    act(() => vi.advanceTimersByTime(16))
    expect(scrollContainer.scrollTop).toBe(ANCHORED_SCROLL_TOP)
  })

  it("乐观用户消息回滚时释放顶置空白", () => {
    const { scrollContainer, view } = setupNewUserMessage()
    Object.defineProperty(scrollContainer, "scrollHeight", {
      configurable: true,
      value: 1200,
    })
    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)

    view.render(completeTurns(3))
    act(() => vi.runAllTimers())

    expect(spacer.style.height).toBe("0px")
    expect(scrollContainer.scrollTop).toBeLessThanOrEqual(ANCHORED_SCROLL_TOP)
  })

  it("释放顶置时空白还很大，归零要过渡而不是瞬间夹紧滚动条——回归用例，真实长会话里复现过几千像素的弹跳", () => {
    // 回归用例：真实场景是回复很短，还没等到内容自然长满一屏、spacer 还很
    // 大就说完了（服务端确认 + sessionIsStreaming/isRevealingAny 同时变
    // false，走 confirm-branch 的"彻底结束"释放分支）。旧实现无条件
    // `spacer.style.height = "0px"`，scrollHeight 在同一帧里骤降 spacer
    // 那么多，浏览器会把 scrollTop 硬夹回新的可滚动范围——真实长会话里
    // 实测到这个瞬间弹跳能有好几千像素，就是用户说的"抖动之后直接弹下去
    // 了"。这里验证：spacer 还很大时释放，归零要走一个短暂的 CSS 过渡
    // （而不是瞬间赋值），过渡结束后再清掉 transition，不影响生成期间
    // 正常的逐帧赋值路径。
    virtualState.indexes = []
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1" || this.dataset.entryId === "server-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const view = renderMessageList(
      [...completeTurns(3), message("user", "local-user-1", { render_id: "stable-render-1" })],
    )
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 1200 })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)
    expect(spacer.style.transition).toBe("")

    // 回复很短，直接说完：服务端确认（entry_id 换正式 ID，render_id 不变）
    // 且这一轮彻底结束（sessionIsStreaming 变 false）——此时 spacer 依然
    // 很大，因为回复内容从没长到需要它自然收缩。
    act(() => setStreaming("message-list-test", false))
    view.render([
      ...completeTurns(3),
      message("user", "server-user-1", { render_id: "stable-render-1" }),
    ])
    act(() => vi.advanceTimersByTime(16))

    expect(spacer.style.height).toBe("0px")
    // 释放这一刻不是瞬间归零，套了一个过渡，浏览器的夹紧会跟着这个过渡
    // 逐帧发生，不是同一帧里骤降。
    expect(spacer.style.transition).not.toBe("")

    // 过渡结束后清掉 transition，不留尾巴影响下一轮正常的逐帧赋值路径。
    act(() => vi.advanceTimersByTime(300))
    expect(spacer.style.transition).toBe("")
  })

  it("乐观用户消息被服务端确认（entry_id 变化但 render_id 不变）时不释放顶置——回归用例，真实浏览器复现过这个 bug", () => {
    // 根因：判断"顶置目标是不是同一条发言"之前用的是 anchorId（`chat-entry-${entry_id}`）。
    // 但乐观发言被服务端确认时，entry_id 会从 local-user-xxx 换成正式 ID——
    // anchorId 跟着变，导致这个判断把"正常确认"误判成"目标变了/被回滚"，
    // 在助手还没开始生成任何内容之前就把顶置提前释放掉。用 render_id（确认
    // 前后不变）才是正确的稳定标识。
    virtualState.indexes = []
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1" || this.dataset.entryId === "server-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const view = renderMessageList(
      [...completeTurns(3), message("user", "local-user-1", { render_id: "stable-render-1" })],
    )
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 1200 })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)

    // 服务端确认：entry_id 换成正式 ID，render_id 不变，回复仍在生成
    // （sessionIsStreaming 还是 true）——顶置不该被释放。
    act(() => setStreaming("message-list-test", true))
    view.render([
      ...completeTurns(3),
      message("user", "server-user-1", { render_id: "stable-render-1" }),
    ])
    act(() => vi.runAllTimers())

    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)
    expect(scrollContainer.scrollTop).toBeGreaterThan(0)
  })

  it("打字机节流逐帧推进期间不重新构建全部历史的 render block——长会话下每帧全量重算是卡顿的根因", () => {
    // 回归用例：真实长会话（几十条历史消息）里实测到，打字机节流每一帧都会
    // 触发 buildMessageListBlocks 对全部历史消息重新 filter/group/build 一遍
    // （因为旧代码把 revealedMessages——套了当前显示文字的消息数组——喂给它，
    // 这个数组每帧都是新引用），历史越长单帧越贵，实测长会话下出现
    // 150ms+ 的掉帧（正常应 ~16.7ms），表现为"吐字卡一下吐好多"，也给
    // use-stick-to-bottom 内部的自动跟随重新武装开了竞态窗口，间接导致
    // "顶置抖动后弹到底部"。
    //
    // 这里验证修复：buildMessageListBlocks 只应该在 messages 这个 prop 真的
    // 变化时调用（对应服务端真实推送新数据，频率远低于 60fps），不应该跟着
    // 打字机节流的每一帧重新调用——不管会话历史有多长，每帧的开销都应该
    // 只取决于"当前正在显示的这一条消息"，不取决于历史总量。
    virtualState.indexes = []
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const buildSpy = vi.spyOn(messageListBlocksModule, "buildMessageListBlocks")

    const longReply = "回".repeat(400)
    const view = renderMessageList([
      ...completeTurns(3),
      message("user", "local-user-1"),
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)
    act(() => setStreaming("message-list-test", true))
    act(() => {
      view.render([
        ...completeTurns(3),
        message("user", "local-user-1"),
        message("assistant", "a1", { content: longReply, status: "streaming" }),
      ])
    })

    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, "scrollHeight", {
      configurable: true,
      get: () => 1200 + Math.min(frameClock, 5000) * 0.3,
    })

    buildSpy.mockClear()
    // 推进几十帧，纯靠打字机节流本身的每帧推进（不重新 render messages）。
    for (let i = 0; i < 30; i += 1) {
      act(() => vi.advanceTimersByTime(16))
    }

    // 这几十帧里 messages 这个 prop 从未变化过——buildMessageListBlocks
    // 不应该被重新调用；调用一次都不该有，因为 renderBlocks 的 useMemo
    // 依赖里根本不包含每帧都变的显示文字。
    expect(buildSpy).not.toHaveBeenCalled()

    buildSpy.mockRestore()
  })

  it("打字机式显示节流逐帧推进时，spacer 跟着每一帧收缩，不用等到真正换行才更新", () => {
    // 打字机节流是逐字增量、多数帧都不会让内容真正换行（ResizeObserver 不触发），
    // 也不会改变 messages 这个 prop 本身（layoutSignature 不变）——只有专门盯着
    // contentReveal.displayedText 的那一路才会在每一帧都重新收一次 spacer。这里
    // 让 scrollHeight 直接读容器当前渲染出的文字长度,不手动调用任何 resize
    // 回调、不重新 render messages,纯粹靠节流本身的每帧推进来验证 spacer 会
    // 跟着收缩，而不是卡在换行/消息变化那个更粗的粒度上不动。
    virtualState.indexes = []
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    // 先给一小段首批内容——命中 hook 的"第一批立即整段显示"分支,把 revealedLen
    // 推到大于 0；紧接着 render 一版长得多的内容,模拟"服务端又推了一大批"，
    // 这样才会真正进入按估算速度逐帧追赶的动画循环（而不是每次都命中"首次
    // 到达直接整段显示"分支，那样测的就不是这次要验证的持续追赶行为了）。
    const longReply = "回".repeat(400)
    const view = renderMessageList([
      ...completeTurns(3),
      message("user", "local-user-1"),
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)
    act(() => setStreaming("message-list-test", true))
    act(() => {
      view.render([
        ...completeTurns(3),
        message("user", "local-user-1"),
        message("assistant", "a1", { content: longReply, status: "streaming" }),
      ])
    })

    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    // scrollHeight 直接跟着动画时钟（frameClock，每帧固定 +16）线性增长，模拟
    // "内容持续在长高"——特意不挂到容器实际文字长度上，避免 completeTurns(3)
    // 这些历史消息的基础长度干扰，只想单纯验证"时间推进、没有别的触发信号时，
    // spacer 会不会跟着收缩"。封顶在一个远小于 clientHeight 的值，保证一直
    // 处于"内容还没填满、需要 spacer 撑住顶置"的区间。
    Object.defineProperty(scrollContainer, "scrollHeight", {
      configurable: true,
      get: () => 1200 + Math.min(frameClock, 5000) * 0.3,
    })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    const afterPin = Number.parseFloat(spacer.style.height)
    expect(afterPin).toBeGreaterThan(0)

    // 后面这几百毫秒里没有再 render 新的 messages（layoutSignature 不变），
    // 也没有手动触发任何 resize 回调——唯一在变的只有打字机节流内部的显示
    // 进度。spacer 应该跟着持续收缩，不能停在刚建立顶置那一刻的高度不动。
    const heights: number[] = [afterPin]
    for (let i = 0; i < 5; i += 1) {
      act(() => vi.advanceTimersByTime(300))
      heights.push(Number.parseFloat(spacer.style.height))
    }

    expect(heights.at(-1)).toBeLessThan(heights[0])
    for (let i = 1; i < heights.length; i += 1) {
      expect(heights[i]).toBeLessThanOrEqual(heights[i - 1])
    }
  })

  it("回复长到超出一屏、空白收完后顶置真正释放——不再没完没了地把手动滚动纠正回去", () => {
    // 回归用例：真实场景是一张很长的表格（生成耗时十几秒），内容早早超出
    // 一屏，spacer 很快收到 0。旧实现只清了 heldStickToBottomRef，
    // newTurnPinActiveRef 还是 true——scheduleNewTurnSpacerUpdate 在打字机
    // 节流的每一帧都会重新调用 placeLatestUserAtTop，把 scrollTop 强制纠正
    // 回锚点位置：用户想手动往下滚看后面还在生成的内容，会在下一帧就被弹
    // 回去，观感就是"生成过程中滑不下去、也不跟着生成节奏走"。这里验证：
    // spacer 收到 0 之后，即使内容还在继续增长、用户把 scrollTop 改到别处，
    // 也不会再被强制纠正回去。
    virtualState.indexes = []
    let frameClock = 0
    vi.spyOn(performance, "now").mockImplementation(() => frameClock)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      window.setTimeout(() => {
        frameClock += 16
        callback(frameClock)
      }, 16),
    )
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(1000 - scrollTop, 1100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const longReply = "回".repeat(400)
    const view = renderMessageList([
      ...completeTurns(3),
      message("user", "local-user-1"),
      message("assistant", "a1", { content: "第", status: "streaming" }),
    ])
    mountedRoots.push(view)
    act(() => setStreaming("message-list-test", true))
    act(() => {
      view.render([
        ...completeTurns(3),
        message("user", "local-user-1"),
        message("assistant", "a1", { content: longReply, status: "streaming" }),
      ])
    })

    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    // 跟前一个用例故意封顶在"远小于一屏"不同：这里让它涨过
    // targetScrollTop(976) + clientHeight(800) = 1776，模拟"一张大表格，内容
    // 早早超出一屏"。
    let mockedScrollHeight = 1200
    Object.defineProperty(scrollContainer, "scrollHeight", {
      configurable: true,
      get: () => mockedScrollHeight,
    })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const spacer = view.container.querySelector(
      "[data-test-scroll-content='true'] > [aria-hidden='true']",
    ) as HTMLElement
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)

    // 内容长成一张大表格，一下子超出一屏——spacer 应该收到 0。
    mockedScrollHeight = 3000
    act(() => vi.advanceTimersByTime(300))
    expect(spacer.style.height).toBe("0px")

    // 用户手动往下滚，看后面还在生成的内容。
    scrollContainer.scrollTop = 50

    // 内容继续增长（还在流式生成），但顶置应该已经真正释放——不能把用户
    // 刚才的手动滚动纠正回去。
    mockedScrollHeight = 4000
    act(() => vi.advanceTimersByTime(300))
    act(() => vi.advanceTimersByTime(300))

    expect(scrollContainer.scrollTop).toBe(50)
  })

  it("锚点上方内容的高度被重新测量修正时，重新纠正滚动位置而不是只收尾部 spacer", () => {
    // 模拟"上面已经有很多历史"场景下的一种真实情况：长历史压缩进虚拟前缀，
    // 用估算高度占位；顶置把锚点滚到视口顶部附近后，前缀边界附近的行第一次
    // 真实挂载测量，估算值被修正，前缀总高度一变，锚点在容器里的绝对位置就
    // 跟着挪了——这时候只收尾部 spacer 没用，因为问题出在锚点"上方"，不是
    // "下方"。这里不依赖真实的虚拟器实现（测试里 @tanstack/react-virtual 整个
    // 是 mock 的），直接用 getBoundingClientRect 模拟"锚点上方内容变高了"这个
    // 后果本身：同一个 scrollTop 下，锚点的绝对位置从 1000 变成 1400。
    virtualState.indexes = []
    let prefixHeight = 1000
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 800)
      if (this.dataset.entryId === "local-user-1") {
        const scrollTop =
          (document.querySelector("[data-test-scroll-container='true']") as HTMLElement | null)
            ?.scrollTop ?? 0
        return rect(prefixHeight - scrollTop, prefixHeight + 100 - scrollTop)
      }
      return rect(2000, 2100)
    })

    const view = renderMessageList([...completeTurns(3), message("user", "local-user-1")])
    mountedRoots.push(view)
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, "scrollHeight", { configurable: true, value: 3000 })

    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))
    const pinnedScrollTop = scrollContainer.scrollTop
    expect(pinnedScrollTop).toBe(ANCHORED_SCROLL_TOP)

    // 上方内容的估算高度被真实测量修正——锚点的绝对位置往下挪了 400px，
    // scrollTop 还没变，锚点在屏幕上的位置会跟着往下漂移。触发 ResizeObserver
    // （对应真实场景里某一行第一次真实挂载测量时触发的回调），验证顶置会重新
    // 核对锚点当前位置、把 scrollTop 也跟着纠正过去，而不是放任锚点漂走。
    prefixHeight = 1400
    act(() => {
      for (const observer of FakeResizeObserver.instances) observer.trigger([scrollContainer])
    })
    // 400px 的纠正距离超过了动画的最小触发阈值，会走跟建立顶置时同一条自驱动
    // 动画路径（而不是瞬间跳过去）——等动画跑完再断言最终落点。
    act(() => vi.advanceTimersByTime(NEW_TURN_SCROLL_DURATION_MS + 64))

    expect(scrollContainer.scrollTop).toBe(pinnedScrollTop + 400)
  })
})

describe("MessageList resident-to-virtual anchor", () => {
  it.each([
    ["折叠工具结果", 30],
    ["展开工具结果", 80],
  ])("%s 的边界交接把 viewport offset 恢复到 1px 内", (_label, offsetChange) => {
    virtualState.indexes = [0, 1, 2, 3]
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testScrollContainer === "true") return rect(0, 1000)
      if (this.dataset.globalBlockIndex === "3") {
        const isVirtual = this.parentElement?.dataset.virtualPrefix === "true"
        const top = isVirtual ? 100 + offsetChange : 100
        return rect(top, top + 320)
      }
      return rect(2000, 2100)
    })

    const view = renderMessageList(completeTurns(9))
    mountedRoots.push(view)
    act(() => vi.runAllTimers())
    const scrollContainer = view.container.querySelector(
      "[data-test-scroll-container='true']",
    ) as HTMLElement
    scrollContainer.scrollTop = 500

    view.render(completeTurns(10))
    act(() => vi.runAllTimers())

    expect(Math.abs(scrollContainer.scrollTop - (500 + offsetChange))).toBeLessThanOrEqual(1)
  })
})

describe("MessageList 刻度轨跨页定位", () => {
  it("刻度轨条目来自服务端目录，窗口外的发言也在轨上", async () => {
    turnIndexSource.items = turnIndexFrom(completeTurns(10))
    const view = renderMessageList(completeTurns(3))
    mountedRoots.push(view)
    await flushAsyncWork()

    // 已加载窗口只有 3 条用户发言，轨上却有 10 条：多出来的只能来自目录——
    // 窗口外的发言在本地推不出来。
    expect(railMarkers(view.container).map((button) => button.dataset.navId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `user-${index + 1}`),
    )
    expect(view.container.querySelector("[data-entry-id='user-9']")).toBeNull()
    expect(turnIndexSource.calls).toBe(1)
  })

  it("点击已加载的发言不发请求，直接滚动并高亮那一行", async () => {
    const messages = completeTurns(3)
    turnIndexSource.items = turnIndexFrom(messages)
    const view = renderMessageList(messages)
    mountedRoots.push(view)
    await flushAsyncWork()

    const marker = railMarkers(view.container).find((button) => button.dataset.navId === "user-2")
    act(() => marker?.click())

    // 目标行已经挂出来了：定位请求一次都不该发，目录也不用重拉。
    expect(locateHistoryWindow).not.toHaveBeenCalled()
    expect(turnIndexSource.calls).toBe(1)
    const row = view.container.querySelector("[data-entry-id='user-2']") as HTMLElement
    expect(row.classList.contains("blade-turn-nav-flash")).toBe(true)
    expect(vi.mocked(HTMLElement.prototype.scrollIntoView).mock.contexts).toContain(row)
  })

  it("点击窗口外的发言只发一次定位请求，并显示正在定位", async () => {
    turnIndexSource.items = turnIndexFrom(completeTurns(10))
    // 定位还挂在网上：这正是"正在定位"提示该出现的时刻。
    locateHistoryWindow.mockImplementation(() => new Promise<boolean>(() => {}))
    const view = renderMessageList(completeTurns(3))
    mountedRoots.push(view)
    await flushAsyncWork()

    const marker = railMarkers(view.container).find((button) => button.dataset.navId === "user-9")
    act(() => marker?.click())

    expect(locateHistoryWindow).toHaveBeenCalledTimes(1)
    expect(locateHistoryWindow).toHaveBeenCalledWith("message-list-test", "user-9")
    expect(view.container.textContent).toContain("正在定位到这条发言…")
    // 窗口还没到、行也不在：这一帧先别滚，滚错位置比不滚更糟。
    expect(vi.mocked(HTMLElement.prototype.scrollIntoView)).not.toHaveBeenCalled()
  })

  it("定位失败时提示可重试、窗口原样保留，重试再发一次请求", async () => {
    turnIndexSource.items = turnIndexFrom(completeTurns(10))
    const view = renderMessageList(completeTurns(3))
    mountedRoots.push(view)
    await flushAsyncWork()

    act(() =>
      railMarkers(view.container).find((button) => button.dataset.navId === "user-9")?.click(),
    )
    await flushAsyncWork()

    expect(locateHistoryWindow).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).toContain("没能定位到这条发言，请重试。")
    const retry = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>("nav button"),
    ).find((button) => button.textContent === "重试")
    expect(retry).toBeDefined()
    // 失败不动滚动，也不换窗口：已经加载的发言还在原处。
    expect(vi.mocked(HTMLElement.prototype.scrollIntoView)).not.toHaveBeenCalled()
    expect(view.container.querySelector("[data-entry-id='user-1']")).not.toBeNull()
    expect(view.container.querySelector("[data-entry-id='user-3']")).not.toBeNull()

    act(() => retry?.click())
    await flushAsyncWork()

    expect(locateHistoryWindow).toHaveBeenCalledTimes(2)
    expect(locateHistoryWindow).toHaveBeenLastCalledWith("message-list-test", "user-9")
  })

  it("定位成功后窗口换成目标到最新，目标行滚动并高亮，无需再点一次", async () => {
    turnIndexSource.items = turnIndexFrom(completeTurns(10))
    let resolveLocate!: (value: boolean) => void
    locateHistoryWindow.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLocate = resolve
        }),
    )
    // 初始窗口只有最后两轮：目标 user-2 不在窗口里，轨上也点得到它。
    const view = renderMessageList(completeTurns(10).slice(16))
    mountedRoots.push(view)
    await flushAsyncWork()

    act(() =>
      railMarkers(view.container).find((button) => button.dataset.navId === "user-2")?.click(),
    )
    expect(locateHistoryWindow).toHaveBeenCalledTimes(1)

    // 定位提交 = 服务端把窗口换成「user-2 到最新」：这里用一次重渲染模拟这次提交，
    // 目标行（虚拟前缀里的第一条）随后真的挂出来。
    virtualState.indexes = [0]
    act(() => {
      view.render(completeTurns(10).slice(2))
      vi.runAllTimers()
    })
    await act(async () => {
      resolveLocate(true)
    })
    await flushAsyncWork()
    // 只推进几帧（rAF ≈16ms/帧）。不能用 runAllTimers：那会把 1.6s 后的
    // 高亮褪色定时器也一起跑掉，用例就再也看不到高亮类名了。
    act(() => vi.advanceTimersByTime(48))
    await flushAsyncWork()

    const row = view.container.querySelector("[data-entry-id='user-2']") as HTMLElement
    expect(row).not.toBeNull()
    expect(row.classList.contains("blade-turn-nav-flash")).toBe(true)
    expect(vi.mocked(HTMLElement.prototype.scrollIntoView).mock.contexts).toContain(row)
    // 全程只有那一次定位请求：窗口不是被外部改写的，目录不用重拉。
    expect(locateHistoryWindow).toHaveBeenCalledTimes(1)
    expect(turnIndexSource.calls).toBe(1)
  })

  it("分享会话不请求目录，刻度轨条目由已加载发言推出", () => {
    const view = renderMessageList(completeTurns(3), { sessionId: "share:token" })
    mountedRoots.push(view)

    // 分享页是 token 伪会话，服务端没有它的目录接口；它的历史本来就是整份加载的，
    // 才推得出窗口里这几条。
    expect(turnIndexSource.calls).toBe(0)
    expect(railMarkers(view.container).map((button) => button.dataset.navId)).toEqual([
      "user-1",
      "user-2",
      "user-3",
    ])
  })
})

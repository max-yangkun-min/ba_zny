import type { ChatMessage } from "@blade-hq/agent-client"
import { act, fireEvent, render } from "@testing-library/react"
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MessageList } from "../src/components/MessageList"

function message(role: ChatMessage["role"], entryId: string, content: string): ChatMessage {
  return {
    role,
    entry_id: entryId,
    content,
    status: "completed",
    loop_name: "root",
  }
}

describe("SDK MessageList 新发言顶置", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(performance.now()), 16),
    )
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("生成状态区域位于 busy 助手轮之外且不改变普通态 DOM", () => {
    const messages = [message("user", "streaming-user", "开始生成")]
    const view = render(
      <MessageList sessionId="streaming-status" messages={messages} isStreaming />,
    )

    const status = view.getByRole("status")
    const busyTurn = view.container.querySelector('[aria-busy="true"]')
    expect(status.textContent).toBe("正在生成回复")
    expect(busyTurn).not.toBeNull()
    expect(busyTurn?.contains(status)).toBe(false)

    view.rerender(
      <MessageList sessionId="streaming-status" messages={messages} isStreaming={false} />,
    )
    expect(view.queryByRole("status")).toBeNull()
  })

  it("历史 sentinel 进入视口时只触发一次 older 请求", async () => {
    let callback: IntersectionObserverCallback | null = null
    class FakeIntersectionObserver {
      constructor(next: IntersectionObserverCallback) { callback = next }
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() { return [] }
      root = null
      rootMargin = ""
      thresholds = []
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
    let resolve!: (advanced: boolean) => void
    const pending = new Promise<boolean>((done) => { resolve = done })
    const loadOlder = vi.fn((beforeCommit?: () => void) => {
      beforeCommit?.()
      return pending
    })
    const view = render(
      <MessageList
        sessionId="paged"
        messages={[message("assistant", "recent", "最近消息")]}
        isStreaming={false}
        historyPaging={{ hasOlder: true, loading: false, loadOlder }}
      />,
    )
    const sentinel = view.container.querySelector("[data-history-sentinel]")
    expect(sentinel).not.toBeNull()

    act(() => {
      callback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      callback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    expect(loadOlder).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolve(true)
      await pending
      vi.runAllTimers()
    })
  })

  it("游标前进但页面无可见行时仍继续加载，并在提交布局后恢复锚点", async () => {
    let callback: IntersectionObserverCallback | null = null
    class FakeIntersectionObserver {
      constructor(next: IntersectionObserverCallback) { callback = next }
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() { return [] }
      root = null
      rootMargin = ""
      thresholds = []
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)

    let layoutHeight = 100
    let committedPages = 0
    const fetchOlder = vi.fn()
    const loadOlder = vi.fn(async (beforeCommit?: () => void) => {
      if (committedPages >= 2) return false
      fetchOlder()
      beforeCommit?.()
      committedPages += 1
      // 第一页模拟只有 child/hidden turns：cursor 前进但 DOM 高度不变。
      if (committedPages === 2) layoutHeight += 100
      return true
    })
    function Harness() {
      const [page, setPage] = useState(0)
      const load = async (beforeCommit?: () => void) => {
        const advanced = await loadOlder(beforeCommit)
        setPage((current) => current + 1)
        return advanced
      }
      return (
        <MessageList
          sessionId="underfilled"
          messages={[
            ...Array.from({ length: Math.max(0, page - 1) }, (_, index) =>
              message("user", `older-${index}`, `更早 ${index}`),
            ),
            message("assistant", "recent-anchor", "最近消息"),
          ]}
          isStreaming={false}
          historyPaging={{ hasOlder: page < 2, loading: false, loadOlder: load }}
        />
      )
    }
    const view = render(<Harness />)
    const content = view.container.querySelector(".blade-chat-messages-scroll") as HTMLElement
    const scroller = content.parentElement as HTMLElement
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, get: () => 500 },
      scrollHeight: { configurable: true, get: () => layoutHeight },
      scrollTop: { configurable: true, writable: true, value: 0 },
    })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const entryId = this.dataset.entryId
      const top = entryId === "recent-anchor" ? 20 + committedPages * 100 : 0
      return {
        x: 0,
        y: top,
        top,
        right: 100,
        bottom: top + 20,
        left: 0,
        width: 100,
        height: 20,
        toJSON: () => ({}),
      }
    })

    await act(async () => {
      callback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await vi.runAllTimersAsync()
    })

    expect(fetchOlder).toHaveBeenCalledTimes(2)
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(100)
  })

  it("游标未前进时停止自动补页，避免失败后无限重试", async () => {
    let callback: IntersectionObserverCallback | null = null
    class FakeIntersectionObserver {
      constructor(next: IntersectionObserverCallback) { callback = next }
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() { return [] }
      root = null
      rootMargin = ""
      thresholds = []
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
    const loadOlder = vi.fn(async () => false)
    const view = render(
      <MessageList
        sessionId="failed-page"
        messages={[message("assistant", "recent", "最近消息")]}
        isStreaming={false}
        historyPaging={{ hasOlder: true, loading: false, loadOlder }}
      />,
    )
    const content = view.container.querySelector(".blade-chat-messages-scroll") as HTMLElement
    const scroller = content.parentElement as HTMLElement
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, value: 100 },
    })

    await act(async () => {
      callback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await vi.runAllTimersAsync()
    })

    expect(loadOlder).toHaveBeenCalledTimes(1)
  })

  it("题卡回答的乐观用户消息到达时补足空白并放到视口顶部", () => {
    const initialMessages = Array.from({ length: 4 }, (_, index) => [
      message("user", `user-${index + 1}`, `第 ${index + 1} 问`),
      message("assistant", `assistant-${index + 1}`, `第 ${index + 1} 答`),
    ]).flat()
    const questionMessage: ChatMessage = {
      ...message("assistant", "assistant-question", "请确认"),
      status: "paused",
      tool_calls: [
        {
          id: "ask-1",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [
              {
                question: "是否继续？",
                options: [{ label: "继续", description: "保持当前方式" }],
              },
            ],
          }),
          status: "awaiting_answer",
        },
      ],
    }
    const onAnswer = vi.fn()
    const view = render(
      <MessageList
        sessionId="s1"
        messages={[...initialMessages, questionMessage]}
        isStreaming={false}
        sessionStatus="waiting_for_input"
        onAnswer={onAnswer}
      />,
      { reactStrictMode: true },
    )
    let content = view.container.querySelector(
      ".blade-chat-messages-scroll",
    ) as HTMLElement
    let scroller = content.parentElement as HTMLElement
    let baseScrollHeight = 900
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 })
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () =>
        baseScrollHeight +
        (Number.parseFloat(content.style.getPropertyValue("--blade-chat-pin-spacer")) || 0),
    })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === scroller) return new DOMRect(0, 0, 320, 400)
      if (this.classList.contains("blade-chat-user-row")) {
        const rows = Array.from(content.querySelectorAll(".blade-chat-user-row"))
        const index = rows.indexOf(this)
        return new DOMRect(0, index * 200 - scroller.scrollTop + 24, 320, 80)
      }
      return new DOMRect(0, 0, 320, 80)
    })

    fireEvent.click(view.getByRole("button", { name: /继续\s+保持当前方式/ }))
    fireEvent.click(view.getByRole("button", { name: "确认" }))
    expect(onAnswer).toHaveBeenCalledTimes(1)

    act(() => {
      view.rerender(
        <MessageList
          sessionId="s1"
          messages={[
            ...initialMessages,
            questionMessage,
            message("user", "local-user-answer-5", "第五问"),
          ]}
          isStreaming
          sessionStatus="running"
          onAnswer={onAnswer}
        />,
      )
    })
    act(() => vi.runAllTimers())

    // 301px 而不是 300px：跟 use-stick-to-bottom 内部"底部 = scrollHeight - 1
    // - clientHeight"的定义对齐，见 use-message-pin.ts 里 nextSpacerHeight 的
    // 注释。
    expect(content.style.getPropertyValue("--blade-chat-pin-spacer")).toBe("301px")
    expect(scroller.scrollTop).toBe(800)
    expect(
      content.querySelectorAll<HTMLElement>(".blade-chat-user-row").item(4)
        .getBoundingClientRect().top,
    ).toBe(24)

    const answerMessage = {
      ...message("user", "answer-turn-5", "第五问"),
      render_id: "local-user-answer-5",
    }
    baseScrollHeight = 1100
    act(() => {
      view.rerender(
        <MessageList
          sessionId="s1"
          messages={[
            ...initialMessages,
            questionMessage,
            answerMessage,
            message("assistant", "assistant-5", "第五答"),
            message("user", "local-user-request-6", "第六问"),
          ]}
          isStreaming
          sessionStatus="running"
          onAnswer={onAnswer}
        />,
      )
    })
    act(() => vi.runAllTimers())
    expect(scroller.scrollTop).toBe(1000)
    expect(
      content.querySelectorAll<HTMLElement>(".blade-chat-user-row").item(5)
        .getBoundingClientRect().top,
    ).toBe(24)

    baseScrollHeight = 500
    const previousScroller = scroller
    act(() =>
      view.rerender(
        <MessageList
          sessionId="s2"
          messages={[
            message("user", "server-history-user", "新会话历史问题"),
            message("assistant", "server-history-assistant", "新会话历史回答"),
          ]}
          isStreaming={false}
        />,
      ),
    )
    content = view.container.querySelector(".blade-chat-messages-scroll") as HTMLElement
    scroller = content.parentElement as HTMLElement
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 })
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () =>
        baseScrollHeight +
        (Number.parseFloat(content.style.getPropertyValue("--blade-chat-pin-spacer")) || 0),
    })
    act(() => vi.runAllTimers())
    expect(scroller).not.toBe(previousScroller)
    expect(content.style.getPropertyValue("--blade-chat-pin-spacer")).toBe("")

    baseScrollHeight = 0
    act(() =>
      view.rerender(<MessageList sessionId="s2" messages={[]} isStreaming={false} />),
    )
    act(() => vi.runAllTimers())
    expect(content.style.getPropertyValue("--blade-chat-pin-spacer")).toBe("")

    baseScrollHeight = 100
    act(() =>
      view.rerender(
        <MessageList
          sessionId="s2"
          messages={[{ ...message("user", "reset-user", "重置后的第一问"), entry_id: undefined }]}
          isStreaming
        />,
      ),
    )
    act(() => vi.runAllTimers())
    expect(content.style.getPropertyValue("--blade-chat-pin-spacer")).toBe("301px")
    expect(
      content.querySelector<HTMLElement>(".blade-chat-user-row")?.getBoundingClientRect().top,
    ).toBe(24)

  })

  it("释放顶置时空白还很大，归零要过渡而不是瞬间夹紧滚动条——回归用例，内置 Web 版本真实长会话里复现过几千像素的弹跳", () => {
    // render_id 全程保持不变（乐观态自赋、确认后延续），是判断"目标没有
    // 回滚、可以正常释放"的关键——用 entry_id 判断会把"确认"误判成"换了
    // 新发言"。见 use-message-pin.ts targetKey 的取值逻辑。
    const optimisticMessage = {
      ...message("user", "local-user-pin-release", "新的一句"),
      render_id: "local-user-pin-release",
    }
    const view = render(
      <MessageList sessionId="release-transition" messages={[optimisticMessage]} isStreaming />,
    )
    const content = view.container.querySelector(".blade-chat-messages-scroll") as HTMLElement
    const scroller = content.parentElement as HTMLElement
    // 故意比 clientHeight 小：内容还没长到填满一屏，顶置需要补空白才能把
    // 目标行推到顶部，跟真实场景里"短回复刚说完、空白还没被自然收完"一致。
    const baseScrollHeight = 350
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 })
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () =>
        baseScrollHeight +
        (Number.parseFloat(content.style.getPropertyValue("--blade-chat-pin-spacer")) || 0),
    })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === scroller) return new DOMRect(0, 0, 320, 400)
      if (this.classList.contains("blade-chat-user-row")) return new DOMRect(0, 24, 320, 80)
      return new DOMRect(0, 0, 320, 80)
    })

    act(() => vi.runAllTimers())
    expect(Number.parseFloat(content.style.getPropertyValue("--blade-chat-pin-spacer"))).toBeGreaterThan(0)
    expect(content.style.transition).toBe("")

    // 回复很短，说完了（服务端确认 + isStreaming 变 false）但空白还没被内容
    // 自然长满收完。entry_id 换成服务端 ID，但 render_id 延续不变。
    const confirmedMessage = {
      ...message("user", "confirmed-pin-release", "新的一句"),
      render_id: "local-user-pin-release",
    }
    act(() => {
      view.rerender(
        <MessageList
          sessionId="release-transition"
          messages={[confirmedMessage]}
          isStreaming={false}
        />,
      )
    })
    expect(content.style.transition).toBe("padding-bottom 220ms ease-out")
    expect(content.style.getPropertyValue("--blade-chat-pin-spacer")).toBe("")

    act(() => vi.advanceTimersByTime(240))
    expect(content.style.transition).toBe("")
  })
})

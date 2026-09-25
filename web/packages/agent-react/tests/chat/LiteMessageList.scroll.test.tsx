// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import { LiteMessageList } from "../../src/chat/LiteMessageList"

vi.hoisted(() => {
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

// 精简模式的虚拟列表由宿主注入：这里换成把全部行按 100px 排开的桩
vi.mock("../../src/chat/runtime/environment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/chat/runtime/environment")>()
  return {
    ...actual,
    useChatVirtualizer: ({ count }: { count: number }) => ({
      enabled: true,
      virtualizer: {
        getTotalSize: () => count * 100,
        getVirtualItems: () =>
          Array.from({ length: count }, (_, index) => ({
            index,
            key: index,
            start: index * 100,
            size: 100,
          })),
        getOffsetForIndex: (index: number) => [index * 100, "start"],
        measureElement: () => {},
        scrollToIndex: () => {},
      },
    }),
  }
})

vi.mock("../../src/chat/markdown/MarkdownContent", () => ({
  MarkdownContent: ({ children }: { children: string }) => <div>{children}</div>,
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class FakeResizeObserver {
  static latest: FakeResizeObserver | null = null
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.latest = this
  }

  observe() {}
  disconnect() {}

  trigger(element: Element) {
    this.callback([{ target: element } as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
}

class FakeIntersectionObserver {
  static latest: FakeIntersectionObserver | null = null
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    FakeIntersectionObserver.latest = this
  }

  observe() {}
  disconnect() {}

  trigger(target: Element) {
    this.callback(
      [{ target, isIntersecting: true } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }
}

function message(role: ChatMessage["role"], entryId: string, content: string): ChatMessage {
  return {
    role,
    entry_id: entryId,
    content,
    status: "completed",
    loop_name: "root",
  }
}

describe("LiteMessageList 新发言顶置", () => {
  const roots: Root[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(performance.now()), 16),
    )
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id))
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
  })

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("后台唤醒显示共享卡片并隐藏内部提示词", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    const wake = message("user", "wake", "<system-notification>private-command</system-notification>")
    wake.blocks = [{ type: "system_notification", content: { notification_type: "bg:wakeup" } }]
    act(() => root.render(
      <LiteMessageList sessionId="lite-scroll" messages={[wake]} followup={null} isViewer={false} isLoadingHistory={false} />,
    ))
    expect(container.querySelectorAll("[data-background-wakeup]")).toHaveLength(1)
    expect(container.textContent).toContain("后台任务已结束")
    expect(container.textContent).not.toContain("private-command")
    expect(container.querySelector("button")).toBeNull()
  })

  it("顶部 sentinel 持续相交时只发起一次旧页请求", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    const onLoadOlder = vi.fn<(beforeCommit?: () => void) => Promise<boolean>>(
      () => new Promise<boolean>(() => {}),
    )

    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={[message("user", "user-1", "第一问")]}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          onLoadOlder={onLoadOlder}
        />,
      )
    })
    const sentinel = container.querySelector("[data-history-sentinel]")

    expect(sentinel).not.toBeNull()
    act(() => {
      FakeIntersectionObserver.latest?.trigger(sentinel as Element)
      FakeIntersectionObserver.latest?.trigger(sentinel as Element)
    })

    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    expect(onLoadOlder.mock.calls[0]?.[0]).toEqual(expect.any(Function))
  })

  it("游标修复恢复时重建 sentinel observer", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    const onLoadOlder = vi.fn(async () => false)
    const render = (historyLoadRevision: number) => (
      <LiteMessageList
        sessionId="lite-scroll"
        messages={[message("user", "user-1", "第一问")]}
        followup={null}
        isViewer={false}
        isLoadingHistory={false}
        onLoadOlder={onLoadOlder}
        historyLoadRevision={historyLoadRevision}
      />
    )

    act(() => root.render(render(0)))
    const firstSentinel = container.querySelector("[data-history-sentinel]")

    act(() => root.render(render(1)))
    const restoredSentinel = container.querySelector("[data-history-sentinel]")

    expect(restoredSentinel).not.toBe(firstSentinel)
    act(() => FakeIntersectionObserver.latest?.trigger(restoredSentinel as Element))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
  })

  it("旧页没有增加可见高度时仍按前进的游标补满视口", async () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    let height = 100
    const onLoadOlder = vi.fn(async (beforeCommit?: () => void) => {
      beforeCommit?.()
      const advanced = onLoadOlder.mock.calls.length < 3
      if (advanced) height += 10
      return advanced
    })

    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={[message("user", "user-1", "第一问")]}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          onLoadOlder={onLoadOlder}
        />,
      )
    })
    const scroller = container.firstElementChild as HTMLElement
    const sentinel = container.querySelector("[data-history-sentinel]") as Element
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => height })
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 })

    await act(async () => {
      FakeIntersectionObserver.latest?.trigger(sentinel)
      await vi.runAllTimersAsync()
    })

    expect(onLoadOlder).toHaveBeenCalledTimes(3)
  })

  it("补足尾部空白后仍把最新用户消息滚到视口顶部", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    roots.push(root)
    const initialMessages = Array.from({ length: 4 }, (_, index) => [
      message("user", `user-${index + 1}`, `第 ${index + 1} 问`),
      message("assistant", `assistant-${index + 1}`, `第 ${index + 1} 答`),
    ]).flat()

    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={initialMessages}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
        />,
      )
    })
    const scroller = container.firstElementChild as HTMLElement
    const spacer = scroller.lastElementChild as HTMLElement
    let clientHeight = 400
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    })
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => 900 + (Number.parseFloat(spacer.style.height) || 0),
    })
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 320 })
    Object.defineProperty(scroller, "offsetWidth", { configurable: true, value: 336 })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === scroller) return new DOMRect(0, 0, 336, clientHeight)
      const index = Number(this.dataset.index)
      if (Number.isInteger(index)) {
        return new DOMRect(0, index * 100 - scroller.scrollTop + 24, 320, 80)
      }
      const height = Number.parseFloat(this.style.height) || 0
      return new DOMRect(0, 0, 320, height)
    })

    const nextMessages = [
      ...initialMessages,
      message("user", "local-user-request-2", "第二问"),
    ]
    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={nextMessages}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
        />,
      )
    })
    act(() => {
      vi.runAllTimers()
    })

    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)
    expect(scroller.scrollTop).toBe(800)
    expect(
      container.querySelector<HTMLElement>("[data-lite-row-key='local-user-request-2']")
        ?.getBoundingClientRect().top,
    ).toBe(24)

    // 先排入一次常规维护，再模拟手机软键盘收起；resize 必须把待执行任务
    // 升级为重新落位，不能因为共用同一个 animation frame 而被丢掉。
    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={nextMessages}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          isStreaming
        />,
      )
    })
    clientHeight = 500
    scroller.scrollTop = 700
    act(() => {
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      FakeResizeObserver.latest?.trigger(scroller)
      vi.runAllTimers()
    })

    expect(scroller.scrollTop).toBe(800)
    // useMessagePin 为避免底部 clamp 的 1px 抖动，额外留出 1px。
    expect(Number.parseFloat(spacer.style.height)).toBe(401)
    expect(
      container.querySelector<HTMLElement>("[data-lite-row-key='local-user-request-2']")
        ?.getBoundingClientRect().top,
    ).toBe(24)

    // 内容行消失造成的夹位也必须重新落位，不能只补 spacer。
    scroller.scrollTop = 700
    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={nextMessages}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          isStreaming={false}
        />,
      )
    })
    act(() => vi.runAllTimers())
    expect(scroller.scrollTop).toBe(800)

    const questionButton = document.createElement("button")
    scroller.append(questionButton)
    act(() =>
      questionButton.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })),
    )
    expect(spacer.style.height).toBe("401px")

    act(() =>
      scroller.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaX: 40, deltaY: 0 }),
      ),
    )
    expect(spacer.style.height).toBe("401px")

    // 不猜滚轮、键盘或 overlay scrollbar；任何真实 scrollTop 偏移都释放顶置。
    scroller.scrollTop = 500
    act(() => {
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }))
      vi.runAllTimers()
    })
    expect(spacer.style.height).toBe("0px")
    clientHeight = 600
    act(() => {
      FakeResizeObserver.latest?.trigger(scroller)
      vi.runAllTimers()
    })
    expect(scroller.scrollTop).toBe(500)

    const acknowledgedMessages = nextMessages.map((item) =>
      item.entry_id === "local-user-request-2"
        ? {
            ...item,
            entry_id: "server-user-2",
            render_id: "local-user-request-2",
          }
        : item,
    )
    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={[
            ...acknowledgedMessages,
            message("user", "remote-server-user", "另一客户端发来的消息"),
          ]}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          isStreaming={false}
        />,
      )
    })
    act(() => vi.runAllTimers())
    expect(spacer.style.height).toBe("0px")
    expect(scroller.scrollTop).toBe(500)

    const remoteMessages = [
      ...acknowledgedMessages,
      message("user", "remote-server-user", "另一客户端发来的消息"),
    ]
    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={[
            ...remoteMessages,
            message("user", "local-user-request-3", "本地再次发送"),
          ]}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          isStreaming
        />,
      )
    })
    act(() => vi.runAllTimers())
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(0)

    act(() => {
      root.render(
        <LiteMessageList
          sessionId="lite-scroll"
          messages={[
            ...remoteMessages,
            {
              ...message("user", "server-user-3", "本地再次发送"),
              render_id: "local-user-request-3",
            },
            message("user", "remote-server-user-2", "随后到达的远端消息"),
          ]}
          followup={null}
          isViewer={false}
          isLoadingHistory={false}
          isStreaming={false}
        />,
      )
    })
    act(() => vi.runAllTimers())
    expect(spacer.style.height).toBe("0px")

  })
})

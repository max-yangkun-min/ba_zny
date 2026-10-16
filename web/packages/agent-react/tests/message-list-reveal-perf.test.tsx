import type { ChatMessage } from "@blade-hq/agent-client"
import { act, render as rtlRender } from "@testing-library/react"
import { ChatTestProviders } from "./chat/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const render = (ui: Parameters<typeof rtlRender>[0]) => rtlRender(ui, { wrapper: ChatTestProviders })

const callsByFirstEntryId = new Map<string, ChatMessage[][]>()
vi.mock("../src/chat/AssistantTurnBlock", () => ({
  AssistantTurnBlock: (props: { messages: ChatMessage[] }) => {
    const key = props.messages[0]?.entry_id ?? "unknown"
    const list = callsByFirstEntryId.get(key) ?? []
    list.push(props.messages)
    callsByFirstEntryId.set(key, list)
    return null
  },
}))

const { MessageList } = await import("../src/chat/MessageList")

function message(role: ChatMessage["role"], entryId: string, content: string): ChatMessage {
  return { role, entry_id: entryId, content, status: "completed", loop_name: "root" }
}

describe("SDK MessageList 打字机吐字与历史 block 重算解耦", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(performance.now()), 16),
    )
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id))
    callsByFirstEntryId.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("打字机内部逐帧追赶期间（messages prop 全程不变），更早那轮历史 block 拿到的数组引用原样不变", () => {
    const olderTurn = message("assistant", "older-assistant", "很久以前说完的一段话")
    const userAsk = message("user", "user-ask", "再讲讲这个")
    const shortSeed = "第"
    const longTarget = shortSeed + "一段很长很长的回复内容".repeat(20)

    const view = render(
      <MessageList
        sessionId="reveal-perf"
        messages={[
          olderTurn,
          userAsk,
          { ...message("assistant", "active-assistant", shortSeed), status: "streaming" },
        ]}
        isStreaming
      />,
    )

    act(() => {
      view.rerender(
        <MessageList
          sessionId="reveal-perf"
          messages={[
            olderTurn,
            userAsk,
            { ...message("assistant", "active-assistant", longTarget), status: "streaming" },
          ]}
          isStreaming
        />,
      )
    })

    callsByFirstEntryId.clear()
    for (let i = 0; i < 20; i += 1) {
      act(() => vi.advanceTimersByTime(16))
    }

    const olderCalls = callsByFirstEntryId.get("older-assistant") ?? []
    const activeCalls = callsByFirstEntryId.get("active-assistant") ?? []

    // 收尾：在切回真实定时器之前主动卸载，避免打字机吐字循环里还挂着的
    // rAF 清理函数在 stub 被撤销之后才触发（那样会尝试用真实
    // cancelAnimationFrame 去清一个假定时器生成的 handle，vitest 会报
    // "created with setTimeout but cleared with cancelAnimationFrame"）。
    act(() => view.unmount())

    expect(olderCalls.length).toBeGreaterThan(1)
    expect(activeCalls.length).toBeGreaterThan(1)

    const uniqueOlderRefs = new Set(olderCalls)
    expect(uniqueOlderRefs.size).toBe(1)

    const uniqueActiveRefs = new Set(activeCalls)
    expect(uniqueActiveRefs.size).toBeGreaterThan(1)
  })
})

import type { ChatMessage } from "@blade-hq/agent-client"
import { act, render as rtlRender } from "@testing-library/react"
import { ChatTestProviders } from "./chat/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 组件经 Provider 读会话与环境：渲染时统一套上测试用的 Provider。 */
const render = (ui: Parameters<typeof rtlRender>[0]) => rtlRender(ui, { wrapper: ChatTestProviders })

// 用 mock 组件记录每次收到的 messages 数组引用，按 block 的第一条消息
// entry_id 分桶——直接验证"只有正在吐字的那个 block 才会拿到新数组，
// 更早的历史 block 引用原样不变"，这正是要修的 O(历史)-每帧重算的反面。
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

    // 这一次 rerender 模拟服务端真的推来了新内容——messages prop 确实变了，
    // renderBlocks 理应重算一次，这是合法的、不在测的范围内。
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

    // 从这里开始，真正要验证的部分：只推进 rAF 帧，全程不再碰 messages
    // prop——真实场景里服务端大约 200ms 才推一次新内容，中间这些帧完全是
    // useTypewriterReveal 自己的 state 在推进。旧代码的 bug 恰恰是"就算
    // messages 没变，只要 displayedText 变了也会重新分组整份历史"。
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

    // 更早那轮历史内容和 messages prop 全程都没变，理应全程拿到同一个数组
    // 引用——如果每帧都在重新分组整份历史（旧代码的 bug），这里会看到一堆
    // 不同的引用。
    const uniqueOlderRefs = new Set(olderCalls)
    expect(uniqueOlderRefs.size).toBe(1)

    // 正在吐字的这一轮，打字机每帧显示的字数都在变，理应每次都是新数组
    // （现算现用）。
    const uniqueActiveRefs = new Set(activeCalls)
    expect(uniqueActiveRefs.size).toBeGreaterThan(1)
  })
})

import { type AgentSession, createInitialSessionState, type TurnProjection } from "@blade-hq/agent-client/internal"
import { afterEach, describe, expect, it, vi } from "vitest"
import { buildPendingAskUserAnswer, sendSessionMessage } from "./session-actions"
import { sessionRegistry } from "./session-registry"

function registerFakeSession(sessionId: string, state = createInitialSessionState(sessionId)) {
  const send = vi.fn(async (_content: unknown, _options?: Record<string, unknown>) => true)
  sessionRegistry.registerStatic(sessionId, { sessionId, send, getState: () => state } as unknown as AgentSession)
  return send
}

afterEach(() => {
  sessionRegistry.unregisterStatic("session-opt-in")
})

describe("发送的排队声明", () => {
  it("默认不声明 queueWhenRunning：没有队列面板的宿主不该把消息排进看不见的队列", async () => {
    const send = registerFakeSession("session-opt-in")
    await sendSessionMessage("session-opt-in", "普通提交")
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[1]).toMatchObject({ queueWhenRunning: undefined })
  })

  it("宿主显式声明时才透传 queueWhenRunning", async () => {
    const send = registerFakeSession("session-opt-in")
    await sendSessionMessage("session-opt-in", "排队提交", "executing", undefined, {
      model: "m",
      queueWhenRunning: true,
    })
    expect(send).toHaveBeenCalledWith(
      "排队提交",
      expect.objectContaining({ mode: "executing", model: "m", queueWhenRunning: true }),
    )
  })
})

describe("等待回答时的自由输入", () => {
  it("只在等待回答时把文字当作最近一个子回路提问的自由作答", () => {
    const base = createInitialSessionState("ask")
    const turns: TurnProjection[] = [
      {
        id: "t1",
        turn_id: "t1",
        sequence: 1,
        loop_id: "agent:child",
        role: "assistant" as const,
        status: "streaming" as const,
        blocks: [],
        tool_calls: [
          { id: "ask-1", tool_name: "builtin:AskUserQuestion", display_name: "", arguments: "{}", status: "awaiting_answer" as const },
        ],
        model: null,
        usage: null,
        duration_ms: 0,
      },
    ]
    expect(buildPendingAskUserAnswer({ ...base, turns, status: "running" }, "你好")).toBeUndefined()
    expect(buildPendingAskUserAnswer({ ...base, turns, status: "waiting_for_input" }, " 你好 ")).toEqual({
      tool_call_id: "ask-1",
      selections: {},
      custom: { "0": "你好" },
    })
  })
})

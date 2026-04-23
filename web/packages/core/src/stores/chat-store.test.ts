import { beforeEach, describe, expect, it } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { useChatStore } from "./chat-store"

describe("chat store agent loop status", () => {
  beforeEach(() => {
    useChatStore.setState({
      turns: {},
      messages: {},
      askAnswers: {},
      isStreaming: {},
      agentLoops: {},
      activeCompactions: {},
    })
  })

  it("keeps child loop running while its latest message is still streaming", () => {
    const turns: TurnProjection[] = [
      {
        id: "root-turn-1",
        sequence: 1,
        turn_id: "root-turn-1",
        loop_id: "root",
        role: "assistant",
        status: "completed",
        blocks: [],
        tool_calls: [
          {
            id: "fork-1",
            tool_name: "fork:Agent",
            display_name: "子智能体",
            arguments: '{"description":"检查订单"}',
            status: "pending",
          },
        ],
      },
      {
        id: "child-turn-1",
        sequence: 2,
        turn_id: "child-turn-1",
        loop_id: "agent:child",
        role: "assistant",
        status: "streaming",
        blocks: [{ type: "text", content: "正在核对订单信息" }],
        tool_calls: [],
      },
    ]

    useChatStore.getState().setTurns("session-1", turns)

    expect(useChatStore.getState().agentLoops["session-1"]?.["agent:child"]?.status).toBe("running")
  })
})

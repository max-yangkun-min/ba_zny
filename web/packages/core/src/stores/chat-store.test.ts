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

  it("renders turns by latest sequence instead of insertion order", () => {
    const assistantTurn: TurnProjection = {
      id: "assistant-turn",
      sequence: 1,
      turn_id: "assistant-turn",
      loop_id: "root",
      role: "assistant",
      status: "streaming",
      blocks: [],
      tool_calls: [],
    }
    const compactionTurn: TurnProjection = {
      id: "compaction:cmp-1",
      sequence: 2,
      turn_id: "compaction:cmp-1",
      loop_id: "root",
      kind: "compaction",
      role: "system",
      status: "completed",
      blocks: [],
      tool_calls: [],
      compaction_id: "cmp-1",
      summary_preview: "对话已整理",
    }
    useChatStore.getState().setTurns("session-1", [assistantTurn, compactionTurn])

    useChatStore.getState().upsertTurn("session-1", {
      ...assistantTurn,
      sequence: 3,
      status: "completed",
      blocks: [{ type: "text", content: "最终回答" }],
    })

    expect(useChatStore.getState().messages["session-1"].map((message) => message.content)).toEqual([
      "对话已整理",
      "最终回答",
    ])
  })
})

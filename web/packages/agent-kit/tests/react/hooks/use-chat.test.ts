import { beforeEach, describe, expect, it } from "vitest"
import { buildPendingAskUserAnswer } from "../../../src/react/hooks/./use-chat"
import { useChatStore } from "../../../src/react/hooks/../stores/chat-store"
import { useSessionStore } from "../../../src/react/hooks/../stores/session-store"

describe("buildPendingAskUserAnswer", () => {
  beforeEach(() => {
    useChatStore.setState({
      turns: {
        "session-1": [
          {
            id: "turn-1",
            sequence: 1,
            turn_id: "turn-1",
            loop_id: "agent:child",
            role: "assistant",
            status: "completed",
            blocks: [],
            tool_calls: [
              {
                id: "ask-1",
                tool_name: "AskUserQuestion",
                display_name: "向用户提问",
                arguments: '{"questions":[{"question":"订单编号是什么？"}]}',
                status: "awaiting_answer",
                result: '{"questions":[{"question":"订单编号是什么？"}]}',
              },
            ],
          },
        ],
      },
      messages: {},
      askAnswers: {},
      isStreaming: {},
      agentLoops: {},
      activeCompactions: {},
    })
    useSessionStore.setState((state) => ({
      ...state,
      sessions: [
        {
          id: "session-1",
          intent: "intent",
          status: "waiting_for_input",
          created_at: "2026-04-22T00:00:00Z",
          updated_at: "2026-04-22T00:00:00Z",
        },
      ],
    }))
  })

  it("builds askuserAnswer from pending awaiting_answer child tool call", () => {
    expect(buildPendingAskUserAnswer("session-1", "A-001")).toEqual({
      tool_call_id: "ask-1",
      selections: {},
      custom: { "0": "A-001" },
    })
  })
})

import {
  applyTurnPatch,
  createInitialSessionState,
  type TurnProjection,
  upsertTurn,
  withTurns,
} from "@blade-hq/agent-client/internal"
import { describe, expect, it } from "vitest"
import { buildMessageListBlocks, snapshotMessageListRenderPlan } from "@blade-hq/agent-react/internal"

describe("流式与历史加载渲染等价", () => {
  it("setTurns 与 upsertTurn/applyTurnPatch 生成相同消息和 render plan", () => {
    const userTurn: TurnProjection = {
      id: "user-1",
      sequence: 1,
      turn_id: "user-1",
      loop_id: "root",
      role: "user",
      status: "completed",
      blocks: [{ type: "text", content: "请给出方案" }],
      tool_calls: [],
    }
    const completedAssistant: TurnProjection = {
      id: "assistant-1",
      sequence: 3,
      turn_id: "assistant-1",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [{ type: "text", content: "这是最终方案" }],
      tool_calls: [
        {
          id: "exit-plan-1",
          tool_name: "ExitPlanMode",
          display_name: "结束规划",
          arguments: "{}",
          status: "done",
          result: "ok",
        },
      ],
    }
    const planningExit: TurnProjection = {
      id: "planning-exit",
      sequence: 4,
      turn_id: "planning-exit",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [{ type: "mode_change", content: { from: "planning", to: "executing" } }],
      tool_calls: [],
    }

    const history = withTurns(createInitialSessionState("session-render-history"), [
      userTurn,
      completedAssistant,
      planningExit,
    ])

    let streaming = createInitialSessionState("session-render-streaming")
    streaming = upsertTurn(streaming, userTurn)
    streaming = upsertTurn(streaming, {
      ...completedAssistant,
      sequence: 2,
      status: "streaming",
      blocks: [{ type: "text", content: "这是" }],
      tool_calls: [],
    })
    streaming = applyTurnPatch(streaming, {
      sequence: completedAssistant.sequence,
      turn_id: completedAssistant.turn_id,
      loop_id: completedAssistant.loop_id,
      patch_type: "sync",
      data: { turn: completedAssistant },
    })
    streaming = upsertTurn(streaming, planningExit)

    expect(streaming.messages).toEqual(history.messages)

    const historyPlan = buildMessageListBlocks({
      messages: history.messages,
      agentLoopNames: new Set(Object.keys(history.agentLoops)),
      sessionIsStreaming: false,
    })
    const streamingPlan = buildMessageListBlocks({
      messages: streaming.messages,
      agentLoopNames: new Set(Object.keys(streaming.agentLoops)),
      sessionIsStreaming: false,
    })
    expect(snapshotMessageListRenderPlan(streamingPlan)).toEqual(snapshotMessageListRenderPlan(historyPlan))
  })
})

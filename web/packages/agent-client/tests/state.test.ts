import { describe, expect, it } from "vitest"
import { prependOlder, replaceWindow } from "../src/session/history-page"
import {
  addErrorMessage,
  addUserMessage,
  createInitialSessionState,
  markFailed,
  markInterrupted,
  reconcileHistoricalUserTurns,
  reconcileOptimisticUserTurns,
  upsertTurn,
  upsertTurns,
  withTurns,
  type SessionState,
} from "../src/session/state"
import { latestPostChatFollowup } from "../src/schemas/projection-utils"
import { OOM_MESSAGE } from "../src/shared/oom"
import { makeToolCall, makeTurn, textBlock, thinkingBlock } from "./factories"

function stateWith(turns: Parameters<typeof withTurns>[1]): SessionState {
  return withTurns(createInitialSessionState("s1"), turns)
}

describe("addUserMessage / upsertTurn 乐观更新", () => {
  it("批量认领与逐条相同，并保留子回路、问题答案和活动压缩", () => {
    const child = makeTurn({
      turn_id: "child",
      sequence: 2,
      loop_id: "agent:child",
      parent_fork_tool_call_id: "fork",
      blocks: [textBlock("处理中")],
      status: "streaming",
      memory_refs: [{ id: 7, content_preview: "经验" }],
    })
    const initial = stateWith([
      makeTurn({ sequence: 1, tool_calls: [makeToolCall({
        id: "fork", tool_name: "fork:Agent", arguments: '{"description":"分析数据"}',
      })] }),
      child,
      makeTurn({ sequence: 3, blocks: [{
        type: "ask_user_answer", tool_call_id: "ask", content: { selections: { 0: [1] } },
      }] }),
      makeTurn({ sequence: 4, kind: "compaction", compaction_id: "compact", status: "streaming" }),
    ])
    const state = ["first", "exact", "pending"].reduce(
      (parent, requestId) => addUserMessage(parent, requestId, requestId), initial,
    )
    const exact = makeTurn({
      turn_id: "confirmed-exact", sequence: 10, role: "user", client_request_id: "exact",
      blocks: [textBlock("exact")],
    })
    const fallback = makeTurn({
      turn_id: "confirmed-first", sequence: 8, role: "user", blocks: [textBlock("first")],
    })
    const updates = [
      exact,
      fallback,
      { ...exact, client_request_id: undefined },
      { ...child, sequence: 9, status: "completed" as const, memory_refs: undefined },
    ]
    const batched = upsertTurns(state, updates)
    expect(batched).toEqual(updates.reduce(upsertTurn, state))
    expect(batched.turns.slice(-4).map((turn) => turn.turn_id)).toEqual([
      "local-user-pending", "confirmed-first", "child", "confirmed-exact",
    ])
    expect(batched.messages.find((message) => message.entry_id === exact.turn_id)?.render_id)
      .toBe("local-user-exact")
    expect(batched.messages.find((message) => message.entry_id === fallback.turn_id)?.render_id)
      .toBe("local-user-first")
    expect(batched.turns.find((turn) => turn.turn_id === "child")?.memory_refs).toEqual(child.memory_refs)
    expect(batched.agentLoops["agent:child"]?.status).toBe("done")
    expect(batched.askAnswers.ask).toEqual({ selections: { 0: [1] }, custom: {} })
    expect(batched.activeCompaction?.compaction_id).toBe("compact")
    expect(state.turns).toContain(child)
  })

  it("addUserMessage 注入 local-user 前缀的乐观 turn 并物化为 user 消息", () => {
    const state = addUserMessage(createInitialSessionState("s1"), "你好")
    expect(state.turns).toHaveLength(1)
    expect(state.turns[0].turn_id.startsWith("local-user-")).toBe(true)
    expect(state.turns[0].role).toBe("user")
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({ role: "user", content: "你好" })
  })

  it("乐观 turn 创建时就自带 render_id，不用等服务端确认才有值", () => {
    const state = addUserMessage(createInitialSessionState("s1"), "你好")
    const optimisticTurnId = state.turns[0].turn_id
    expect(state.turns[0].client_render_id).toBe(optimisticTurnId)
    expect(state.messages[0].render_id).toBe(optimisticTurnId)
  })

  it("服务端 user turn 到达时保留乐观消息的渲染 ID", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")
    const optimisticTurnId = state.turns[0].turn_id
    const serverUserTurn = makeTurn({
      turn_id: "u1",
      role: "user",
      sequence: 10,
      blocks: [textBlock("你好")],
    })
    state = upsertTurn(state, serverUserTurn)
    expect(state.turns).toHaveLength(1)
    expect(state.turns[0]).toMatchObject({
      turn_id: "u1",
      status: "completed",
      sequence: 10,
    })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({
      role: "user",
      content: "你好",
      entry_id: "u1",
      render_id: optimisticTurnId,
      status: "completed",
    })
  })

  it("后续 turn 更新会保留服务端用户消息的渲染 ID", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")
    const optimisticTurnId = state.turns[0].turn_id
    state = upsertTurn(
      state,
      makeTurn({ turn_id: "u1", role: "user", sequence: 1, blocks: [textBlock("你好")] }),
    )

    state = upsertTurn(
      state,
      makeTurn({ turn_id: "a1", sequence: 2, status: "streaming", blocks: [] }),
    )

    expect(state.messages[0]).toMatchObject({
      entry_id: "u1",
      render_id: optimisticTurnId,
    })
  })

  it("历史刷新会保留服务端用户消息的渲染 ID", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")
    const optimisticTurnId = state.turns[0].turn_id
    const serverUserTurn = makeTurn({
      turn_id: "u1",
      role: "user",
      sequence: 1,
      blocks: [textBlock("你好")],
    })
    state = upsertTurn(state, serverUserTurn)

    state = withTurns(state, [serverUserTurn])

    expect(state.messages[0]).toMatchObject({
      entry_id: "u1",
      render_id: optimisticTurnId,
    })
  })

  it("批量历史窗口不会把无身份 user 当作乐观消息确认", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")

    state = withTurns(state, [
      makeTurn({ turn_id: "u1", role: "user", sequence: 1, blocks: [textBlock("你好")] }),
    ])

    expect(state.turns[0]).toMatchObject({ turn_id: "u1" })
    expect(state.turns[0].client_render_id).toBeUndefined()
    expect(state.messages[0].render_id).toBeUndefined()
  })

  it("批量历史窗口按 request identity 精确确认乐观消息", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")
    const optimisticTurnId = state.turns[0].turn_id
    const clientRequestId = optimisticTurnId.slice("local-user-".length)

    state = withTurns(state, [
      makeTurn({
        turn_id: "u1",
        role: "user",
        sequence: 1,
        blocks: [textBlock("你好")],
        client_request_id: clientRequestId,
      }),
    ])

    expect(state.turns).toEqual([
      expect.objectContaining({
        turn_id: "u1",
        client_render_id: optimisticTurnId,
        client_request_id: clientRequestId,
      }),
    ])
  })

  it("AskUser answer marker 也按 request identity 精确确认", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "选择 A", "answer-request")

    state = withTurns(state, [
      makeTurn({
        turn_id: "answer-entry",
        role: "assistant",
        sequence: 1,
        blocks: [
          {
            type: "ask_user_answer",
            content: { answer: "选择 A" },
            tool_call_id: "ask-1",
          },
        ],
        client_request_id: "answer-request",
      }),
    ])

    expect(state.turns).toEqual([
      expect.objectContaining({
        turn_id: "answer-entry",
        client_render_id: "local-user-answer-request",
      }),
    ])
  })

  it("live AskUser answer marker 原子替换乐观消息", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "选择 A", "answer-request")

    state = upsertTurn(
      state,
      makeTurn({
        turn_id: "answer-entry",
        role: "assistant",
        sequence: 1,
        blocks: [
          {
            type: "ask_user_answer",
            content: {
              tool_call_id: "ask-1",
              selections: { 0: [0] },
              custom: {},
              answer: "选择 A",
            },
            tool_call_id: "ask-1",
          },
        ],
        client_request_id: "answer-request",
      }),
    )

    expect(state.turns).toEqual([
      expect.objectContaining({
        turn_id: "answer-entry",
        client_render_id: "local-user-answer-request",
      }),
    ])
    expect(state.messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: "选择 A",
        render_id: "local-user-answer-request",
      }),
    ])
  })

  it("首次由 patch 到达的 AskUser answer marker 也替换乐观消息", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "选择 A", "answer-request")
    const marker = makeTurn({
      turn_id: "answer-entry",
      role: "assistant",
      blocks: [
        {
          type: "ask_user_answer",
          content: { answer: "选择 A" },
          tool_call_id: "ask-1",
        },
      ],
      client_request_id: "answer-request",
    })

    state = upsertTurn(state, { ...marker, sequence: 2 })

    expect(state.turns).toEqual([
      expect.objectContaining({
        turn_id: "answer-entry",
        client_render_id: "local-user-answer-request",
      }),
    ])
  })

  it("批量历史窗口不会按位置把乐观渲染 ID 分配给新增用户消息", () => {
    const oldUserTurn = makeTurn({
      turn_id: "u-old",
      role: "user",
      sequence: 1,
      blocks: [textBlock("旧消息")],
    })
    let state = stateWith([oldUserTurn])
    state = addUserMessage(state, "新消息")

    state = withTurns(state, [
      oldUserTurn,
      makeTurn({
        turn_id: "u-new",
        role: "user",
        sequence: 2,
        blocks: [textBlock("新消息")],
      }),
    ])

    expect(state.messages[0]).toMatchObject({ entry_id: "u-old" })
    expect(state.messages[0].render_id).toBeUndefined()
    expect(state.messages[1]).toMatchObject({ entry_id: "u-new" })
    expect(state.messages[1].render_id).toBeUndefined()
  })

  it("服务端 assistant turn 不清理乐观 user turn", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")
    state = upsertTurn(
      state,
      makeTurn({ turn_id: "a1", sequence: 10, blocks: [textBlock("回复")] }),
    )
    expect(state.turns).toHaveLength(2)
    expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant"])
  })

  it("多个乐观 user turn 会被 live real turn 逐个认领", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "第一条")
    const firstOptimisticId = state.turns[0].turn_id
    state = addUserMessage(state, "第二条")
    const secondOptimisticId = state.turns[1].turn_id

    state = upsertTurn(
      state,
      makeTurn({
        turn_id: "u1",
        role: "user",
        sequence: 1,
        blocks: [textBlock("第一条")],
      }),
    )
    expect(state.turns.map((turn) => turn.turn_id)).toEqual(["u1", secondOptimisticId])
    expect(state.turns[0].client_render_id).toBe(firstOptimisticId)

    state = upsertTurn(
      state,
      makeTurn({
        turn_id: "u2",
        role: "user",
        sequence: 2,
        blocks: [textBlock("第二条")],
      }),
    )
    expect(state.turns.map((turn) => turn.turn_id)).toEqual(["u1", "u2"])
    expect(state.turns[1].client_render_id).toBe(secondOptimisticId)
  })

  it("带外部 request identity 的 live user 不会认领本地乐观消息", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "本地消息", "local-request")

    state = upsertTurn(
      state,
      makeTurn({
        turn_id: "foreign-user",
        role: "user",
        sequence: 1,
        blocks: [textBlock("其它客户端")],
        client_request_id: "foreign-request",
      }),
    )

    expect(state.turns.map((turn) => turn.turn_id)).toEqual([
      "local-user-local-request",
      "foreign-user",
    ])
    expect(state.turns[1].client_render_id).toBeUndefined()
  })

  it("exact 与旧服务端 fallback 混合时每个乐观消息只认领一次", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "第一条", "request-a")
    state = addUserMessage(state, "第二条", "request-b")

    const reconciled = reconcileOptimisticUserTurns(state.turns, [
      makeTurn({
        turn_id: "exact-a",
        role: "user",
        sequence: 1,
        client_request_id: "request-a",
      }),
      makeTurn({ turn_id: "legacy-b", role: "user", sequence: 2 }),
    ])

    expect(reconciled).toEqual([
      expect.objectContaining({
        turn_id: "exact-a",
        client_render_id: "local-user-request-a",
      }),
      expect.objectContaining({
        turn_id: "legacy-b",
        client_render_id: "local-user-request-b",
      }),
    ])
  })

  it("首次通过快照到达的 real user turn 也会认领乐观 turn", () => {
    let state = addUserMessage(createInitialSessionState("s1"), "你好")
    const optimisticTurnId = state.turns[0].turn_id
    state = upsertTurn(state, makeTurn({ turn_id: "u1", role: "user", sequence: 10, blocks: [textBlock("你好")] }))

    expect(state.turns).toHaveLength(1)
    expect(state.turns[0]).toMatchObject({
      turn_id: "u1",
      client_render_id: optimisticTurnId,
      sequence: 10,
    })
  })

  it("upsertTurn 按 turn_id 原地替换已有 turn", () => {
    let state = stateWith([
      makeTurn({ turn_id: "a1", sequence: 1, status: "streaming", blocks: [textBlock("部分")] }),
    ])
    state = upsertTurn(
      state,
      makeTurn({ turn_id: "a1", sequence: 1, status: "completed", blocks: [textBlock("完整")] }),
    )
    expect(state.turns).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({ content: "完整", status: "completed" })
  })

  it("withTurns 按 sequence 排序乱序 turn", () => {
    const state = stateWith([
      makeTurn({ turn_id: "b", sequence: 2, blocks: [textBlock("第二")] }),
      makeTurn({ turn_id: "a", sequence: 1, role: "user", blocks: [textBlock("第一")] }),
    ])
    expect(state.messages.map((m) => m.content)).toEqual(["第一", "第二"])
  })
})

describe("reconcileHistoricalUserTurns 全量快照重建", () => {
  it("快照比本地刚发的乐观消息更旧时，不能把这条消息丢掉——回归用例，真实场景里表现为顶置被误判成锚点回滚而提前释放", () => {
    const staleSnapshot = [
      makeTurn({ turn_id: "u1", role: "user", sequence: 1, blocks: [textBlock("第一句")] }),
      makeTurn({ turn_id: "a1", role: "assistant", sequence: 2 }),
    ]
    const state = addUserMessage(
      withTurns(createInitialSessionState("s1"), staleSnapshot),
      "第二句",
    )
    const optimisticTurnB = state.turns[state.turns.length - 1]
    expect(optimisticTurnB.turn_id.startsWith("local-user-")).toBe(true)

    const reconciled = reconcileHistoricalUserTurns(state.turns, staleSnapshot)

    expect(reconciled.some((turn) => turn.turn_id === optimisticTurnB.turn_id)).toBe(true)
  })
})

describe("消息物化：各类 turn → ChatMessage", () => {
  it("text turn：单 text block 直出内容", () => {
    const state = stateWith([makeTurn({ turn_id: "a1", blocks: [textBlock("答案")] })])
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      content: "答案",
      entry_id: "a1",
      loop_name: "root",
      status: "completed",
    })
  })

  it("text turn：多 text block 拼接", () => {
    const state = stateWith([
      makeTurn({ blocks: [textBlock("前半"), textBlock("后半")] }),
    ])
    expect(state.messages[0].content).toBe("前半后半")
  })

  it("thinking block 汇入 reasoning，text 仍是 content", () => {
    const state = stateWith([
      makeTurn({ blocks: [thinkingBlock("思考A"), thinkingBlock("思考B"), textBlock("结论")] }),
    ])
    expect(state.messages[0].reasoning).toBe("思考A\n\n思考B")
    expect(state.messages[0].content).toBe("结论")
  })

  it("tool_calls 映射为 ToolCallInfo，未知状态回退 pending", () => {
    const state = stateWith([
      makeTurn({
        tool_calls: [
          makeToolCall({
            id: "tc1",
            tool_name: "bash:Bash",
            display_name: "运行命令",
            arguments: '{"command":"ls"}',
            status: "done",
            result: "ok",
            duration_ms: 12,
          }),
          makeToolCall({ id: "tc2", status: "weird-status" }),
        ],
      }),
    ])
    const toolCalls = state.messages[0].tool_calls
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls?.[0]).toMatchObject({
      id: "tc1",
      name: "bash:Bash",
      display_name: "运行命令",
      arguments: '{"command":"ls"}',
      status: "done",
      result: "ok",
      duration_ms: 12,
    })
    expect(toolCalls?.[1].status).toBe("pending")
  })

  it("compaction turn 物化为 kind=compaction 消息并带完整元数据", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "c1",
        kind: "compaction",
        compaction_id: "cp-1",
        summary_preview: "摘要预览",
        summary_full: "完整摘要",
        tokens_before: 1000,
        tokens_after: 200,
        saved_ratio: 0.8,
        trigger: "auto",
      }),
    ])
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      kind: "compaction",
      content: "摘要预览",
      compaction: {
        compaction_id: "cp-1",
        summary_preview: "摘要预览",
        summary_full: "完整摘要",
        tokens_before: 1000,
        tokens_after: 200,
        saved_ratio: 0.8,
        trigger: "auto",
      },
    })
  })

  it("streaming compaction 记入 activeCompaction，完成后清空", () => {
    const streaming = stateWith([
      makeTurn({ turn_id: "c1", kind: "compaction", compaction_id: "cp-1", status: "streaming" }),
    ])
    expect(streaming.activeCompaction).toMatchObject({
      turn_id: "c1",
      compaction_id: "cp-1",
      status: "streaming",
    })

    const done = withTurns(streaming, [
      makeTurn({ turn_id: "c1", kind: "compaction", compaction_id: "cp-1", status: "completed" }),
    ])
    expect(done.activeCompaction).toBeNull()
  })

  it("mode_change turn 物化为 kind=mode_change 消息并更新 state.mode", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "m1",
        blocks: [{ type: "mode_change", content: { from: "planning", to: "executing" } }],
      }),
    ])
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      kind: "mode_change",
      entry_id: "m1",
    })
    expect(state.messages[0].content).toBe(JSON.stringify({ from: "planning", to: "executing" }))
    expect(state.mode).toBe("executing")
  })

  it("plan_status turn 物化为 role=tool、kind=plan_status", () => {
    const state = stateWith([
      makeTurn({ blocks: [{ type: "plan_status", content: { steps: 3 } }] }),
    ])
    expect(state.messages[0]).toMatchObject({ role: "tool", kind: "plan_status" })
    expect(state.messages[0].content).toBe(JSON.stringify({ steps: 3 }, null, 2))
  })

  it("ask_user_answer turn 物化为 user 消息，内容取 answer", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "q1",
        blocks: [{ type: "ask_user_answer", content: { answer: "选 A" } }],
      }),
    ])
    expect(state.messages[0]).toMatchObject({ role: "user", content: "选 A", entry_id: "q1" })
  })

  it("ask_user_answer 消息与紧随其后的同内容 user turn 去重", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "q1",
        sequence: 1,
        blocks: [{ type: "ask_user_answer", content: { answer: "选 A" } }],
      }),
      makeTurn({ turn_id: "u1", sequence: 2, role: "user", blocks: [textBlock("选 A")] }),
    ])
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({ role: "user", entry_id: "u1" })
  })

  it("空 system turn（无内容无工具）被过滤", () => {
    const state = stateWith([makeTurn({ role: "system", blocks: [] })])
    expect(state.messages).toHaveLength(0)
  })

  it("system turn 有内容时按 assistant 渲染", () => {
    const state = stateWith([makeTurn({ role: "system", blocks: [textBlock("系统提示")] })])
    expect(state.messages[0]).toMatchObject({ role: "assistant", content: "系统提示" })
  })
})

describe("addErrorMessage 锚点策略", () => {
  it("错误消息锚定在当前最后一个 turn 上", () => {
    let state = stateWith([makeTurn({ turn_id: "a1", blocks: [textBlock("hi")] })])
    state = addErrorMessage(state, "出错了")
    const errorMessage = state.messages.at(-1)
    expect(errorMessage).toMatchObject({ role: "error", content: "出错了" })
    expect(errorMessage?.entry_id?.startsWith("error-anchor:a1:")).toBe(true)
  })

  it("同一 turn 推进（patch/upsert）时错误保留", () => {
    let state = stateWith([
      makeTurn({ turn_id: "a1", sequence: 1, status: "streaming", blocks: [textBlock("v1")] }),
    ])
    state = addErrorMessage(state, "出错了")
    state = upsertTurn(
      state,
      makeTurn({ turn_id: "a1", sequence: 1, status: "completed", blocks: [textBlock("v2")] }),
    )
    expect(state.messages.map((m) => m.role)).toEqual(["assistant", "error"])
    expect(state.messages[0].content).toBe("v2")
  })

  it("新 turn 到达后旧错误消失", () => {
    let state = stateWith([makeTurn({ turn_id: "a1", sequence: 1, blocks: [textBlock("v1")] })])
    state = addErrorMessage(state, "出错了")
    state = upsertTurn(state, makeTurn({ turn_id: "a2", sequence: 2, blocks: [textBlock("新的")] }))
    expect(state.messages.some((m) => m.role === "error")).toBe(false)
  })

  it("无 turn 时错误无锚点，任何 withTurns 都会清掉它", () => {
    let state = addErrorMessage(createInitialSessionState("s1"), "裸错误")
    expect(state.messages[0].entry_id).toBeUndefined()
    state = withTurns(state, [makeTurn({ turn_id: "a1" , blocks: [textBlock("hi")] })])
    expect(state.messages.some((m) => m.role === "error")).toBe(false)
  })
})

describe("历史状态恢复", () => {
  it("存在 awaiting_answer 工具时恢复 waiting_for_input", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "ask-1",
        status: "paused",
        tool_calls: [makeToolCall({ id: "question-1", status: "awaiting_answer" })],
      }),
    ])

    expect(state.status).toBe("waiting_for_input")
  })

  it("从 ask_user_answer 历史还原选项、自定义输入和补充说明", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "q1",
        blocks: [
          {
            type: "ask_user_answer",
            tool_call_id: "ask-1",
            content: {
              selections: { 0: [1] },
              custom: { 1: "别的方案" },
              note: "  再压一点  ",
            },
          },
        ],
      }),
    ])

    expect(state.askAnswers["ask-1"]).toEqual({
      selections: { 0: [1] },
      custom: { 1: "别的方案" },
      note: "再压一点",
    })
  })

  it("空补充说明不写入 askAnswers.note", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "q1",
        blocks: [
          {
            type: "ask_user_answer",
            tool_call_id: "ask-1",
            content: { selections: {}, custom: {}, note: "   " },
          },
        ],
      }),
    ])

    expect(state.askAnswers["ask-1"]).toEqual({ selections: {}, custom: {} })
  })

  it("历史尚未带回答案时保留本地乐观作答", () => {
    const localAnswer = {
      selections: { 0: [0] },
      custom: {},
      note: "再压一点",
    }
    const state = withTurns(
      {
        ...createInitialSessionState("s1"),
        askAnswers: { "ask-1": localAnswer },
      },
      [
        makeTurn({
          tool_calls: [makeToolCall({ id: "ask-1", status: "awaiting_answer" })],
        }),
      ],
    )

    expect(state.askAnswers["ask-1"]).toEqual(localAnswer)
  })

  it("失败的子智能体历史消息恢复为 error", () => {
    const state = stateWith([
      makeTurn({
        turn_id: "root-agent",
        sequence: 1,
        tool_calls: [
          makeToolCall({
            id: "fork-1",
            tool_name: "fork:Agent",
            arguments: '{"description":"分析数据"}',
            status: "pending",
          }),
        ],
      }),
      makeTurn({
        turn_id: "child-failed",
        sequence: 2,
        loop_id: "agent:child",
        status: "failed",
        blocks: [textBlock("处理到一半")],
        parent_fork_tool_call_id: "fork-1",
      }),
    ])

    expect(state.agentLoops["agent:child"]?.status).toBe("error")
  })
})

describe("markInterrupted / markFailed", () => {
  function streamingState() {
    return stateWith([
      makeTurn({ turn_id: "done1", sequence: 1, blocks: [textBlock("完成的")] }),
      makeTurn({
        turn_id: "a1",
        sequence: 2,
        status: "streaming",
        blocks: [textBlock("进行中")],
        tool_calls: [
          makeToolCall({ id: "tc-pending", status: "pending" }),
          makeToolCall({ id: "tc-await", status: "awaiting_answer" }),
          makeToolCall({ id: "tc-done", status: "done" }),
        ],
      }),
    ])
  }

  it("markInterrupted：streaming turn → interrupted，未完成工具 → cancelled", () => {
    const state = markInterrupted(streamingState())
    const turn = state.turns.find((t) => t.turn_id === "a1")
    expect(turn?.status).toBe("interrupted")
    expect(turn?.tool_calls.map((tc) => tc.status)).toEqual(["cancelled", "cancelled", "done"])
    const message = state.messages.find((m) => m.entry_id === "a1")
    expect(message?.status).toBe("interrupted")
    expect(message?.tool_calls?.map((tc) => tc.status)).toEqual(["cancelled", "cancelled", "done"])
    expect(state.turns.find((t) => t.turn_id === "done1")?.status).toBe("completed")
  })

  it("markFailed：streaming turn → failed，未完成工具 → error", () => {
    const state = markFailed(streamingState())
    const turn = state.turns.find((t) => t.turn_id === "a1")
    expect(turn?.status).toBe("failed")
    expect(turn?.tool_calls.map((tc) => tc.status)).toEqual(["error", "error", "done"])
    expect(state.messages.find((m) => m.entry_id === "a1")?.status).toBe("failed")
  })
})

describe("失败回合的错误说明从历史恢复", () => {
  it("确认内存超限的原始报错与实时 system:error 一样换成友好说明", () => {
    const state = withTurns(createInitialSessionState("s-oom"), [
      makeTurn({ turn_id: "u1", role: "user", sequence: 1, blocks: [textBlock("跑一下")] }),
      makeTurn({
        turn_id: "a1",
        sequence: 2,
        status: "failed",
        blocks: [],
        error_message: "sandbox container OOMKilled (exit_code 137)",
      }),
    ])
    const errors = state.messages.filter((message) => message.role === "error")
    expect(errors.map((message) => message.content)).toEqual([OOM_MESSAGE])
    expect(state.errorMessage).toBe(OOM_MESSAGE)
  })

  it("仅提及退出码 137 或非 OOM 的错误说明保持原样，不误报沙盒内存超限", () => {
    const rawError = "sandbox command failed: exit_code 137"
    const state = withTurns(createInitialSessionState("s-exit-137"), [
      makeTurn({ turn_id: "u1", role: "user", sequence: 1, blocks: [textBlock("跑一下")] }),
      makeTurn({
        turn_id: "a1",
        sequence: 2,
        status: "failed",
        blocks: [],
        error_message: rawError,
      }),
    ])
    const errors = state.messages.filter((message) => message.role === "error")
    expect(errors.map((message) => message.content)).toEqual([rawError])
    expect(state.errorMessage).toBe(rawError)
  })
})

describe("同一锚点的错误消息", () => {
  it("连续两条不同错误只保留最新一条，渲染 key 不重复", () => {
    let state = withTurns(createInitialSessionState("s-err"), [
      makeTurn({ turn_id: "u1", role: "user", sequence: 1, blocks: [textBlock("发送")] }),
    ])
    state = addErrorMessage(state, "运行环境变量格式不正确")
    state = addErrorMessage(state, "应用上下文格式不正确")
    const errors = state.messages.filter((message) => message.role === "error")
    expect(errors.map((message) => message.content)).toEqual(["应用上下文格式不正确"])
    expect(new Set(state.messages.map((message) => message.entry_id)).size).toBe(state.messages.length)
  })
})

describe("latestPostChatFollowup", () => {
  it("新用户消息进入列表后不再显示回答整理", () => {
    const assistant = makeTurn({
      turn_id: "assistant-1",
      sequence: 1,
      blocks: [textBlock("已经完成")],
      post_chat_followup: {
        assistant_entry_id: "assistant-1",
        recaption: "已经完成",
        suggestions: ["继续一", "继续二", "继续三"],
        feedback_eligible: true,
        feedback_scope: "latest_result",
      },
    })
    const user = makeTurn({ turn_id: "user-1", sequence: 2, role: "user", blocks: [textBlock("继续")] })

    expect(latestPostChatFollowup([assistant])).toEqual(assistant.post_chat_followup)
    expect(latestPostChatFollowup([assistant, user])).toBeNull()
  })
})


it("多块用户内容保留图片部件而非拼成 JSON 文本", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }
  const state = stateWith([makeTurn({ role: "user", blocks: [textBlock([image]), textBlock("补充说明")] })])
  expect(state.messages[0].content).toEqual([image, { type: "text", text: "补充说明" }])
})


it("原始历史中的纯图片输入在 SDK 消息中仍为图片部件", async () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }
  const turns = [makeTurn({ turn_id: "image-user", role: "user", blocks: [{ type: "text", content: [image] }] })]
  expect(stateWith(turns).messages[0].content).toEqual([image])
})

describe("compaction 残留与历史窗口对齐 (#4321)", () => {
  it("replaceWindow 与 prependOlder 中同 ID 持久终态优先于更晚到达的临时 streaming", () => {
    const streaming = makeTurn({
      turn_id: "compaction:cmp-1",
      sequence: 5,
      kind: "compaction",
      compaction_id: "cmp-1",
      status: "streaming",
      trigger: "auto",
    })
    const completed = makeTurn({
      turn_id: "compaction:cmp-1",
      sequence: 2,
      kind: "compaction",
      compaction_id: "cmp-1",
      status: "completed",
      summary_preview: "权威摘要",
      summary_full: "权威完整摘要",
      trigger: "auto",
    })

    const replaced = replaceWindow([streaming], [completed], 1, {
      current: 2,
      byTurnId: new Map([["compaction:cmp-1", 2]]),
    })
    expect(replaced).toHaveLength(1)
    expect(replaced[0]).toMatchObject({
      turn_id: "compaction:cmp-1",
      status: "completed",
      summary_preview: "权威摘要",
    })

    const prepended = prependOlder([streaming], [completed])
    expect(prepended).toHaveLength(1)
    expect(prepended[0]).toMatchObject({
      turn_id: "compaction:cmp-1",
      status: "completed",
      summary_preview: "权威摘要",
    })
  })

  it("同 ID 已终态的压缩不会被迟到的 streaming turn 回退", () => {
    let state = stateWith([
      makeTurn({
        turn_id: "compaction:cmp-1",
        sequence: 1,
        kind: "compaction",
        compaction_id: "cmp-1",
        status: "completed",
        summary_preview: "已完成摘要",
      }),
    ])
    state = upsertTurn(
      state,
      makeTurn({
        turn_id: "compaction:cmp-1",
        sequence: 2,
        kind: "compaction",
        compaction_id: "cmp-1",
        status: "streaming",
      }),
    )
    expect(state.activeCompaction).toBeNull()
    expect(state.turns[0]).toMatchObject({
      turn_id: "compaction:cmp-1",
      status: "completed",
      summary_preview: "已完成摘要",
    })
  })
})

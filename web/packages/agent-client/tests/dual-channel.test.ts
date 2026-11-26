import { describe, expect, it } from "vitest"
import {
  addUserMessage,
  createInitialSessionState,
  reconcileOptimisticUserTurns,
  upsertTurn,
  withTurns,
} from "../src/session/state"
import type { TurnProjection } from "../src/schemas/projection"
import { ClientProjectionBuilder } from "../src/shared/projection"
import { makeToolCall, makeTurn, textBlock, thinkingBlock } from "./factories"


function finalTurns(): TurnProjection[] {
  return [
    makeTurn({
      turn_id: "u1",
      sequence: 1,
      role: "user",
      status: "completed",
      blocks: [textBlock("帮我统计销售数据")],
    }),
    makeTurn({
      turn_id: "a1",
      sequence: 2,
      role: "assistant",
      status: "completed",
      blocks: [thinkingBlock("先看有哪些文件"), textBlock("统计完成，共 3 个文件。")],
      tool_calls: [
        makeToolCall({
          id: "tc1",
          tool_name: "bash:Bash",
          arguments: '{"command":"ls"}',
          status: "done",
          result: "a.csv b.csv c.csv",
        }),
      ],
    }),
    makeTurn({
      turn_id: "m1",
      sequence: 3,
      role: "assistant",
      status: "completed",
      blocks: [{ type: "mode_change", content: { from: "planning", to: "executing" } }],
    }),
  ]
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

describe("双通道等价性", () => {

  it("流式重试只保留成功尝试的首 token 耗时", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "retry" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "旧", first_token_ms: 100, first_token_delivery_ms: 90 } },
      { type: "llm:stream:reset", payload: { loop_name: "root" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "新", first_token_ms: 220 } },
      { type: "llm:first_token:delivered", payload: { loop_name: "root", first_token_delivery_ms: 15 } },
      { type: "llm:response:done", payload: { loop_name: "root", content: "新", first_token_ms: 220, stream_duration_ms: 500 } },
    ])
    const latest = [...updates].reverse().find((update) => update.kind === "upsert")
    expect(latest?.kind === "upsert" ? latest.turn : null).toMatchObject({
      first_token_ms: 220,
      first_token_delivery_ms: 15,
    })
  })

  it("跨轮延迟确认按 turn ID 更新原轮，不污染当前轮", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "old-turn" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "旧轮" } },
      { type: "llm:response:done", payload: { loop_name: "root", content: "旧轮" } },
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "current-turn" } },
      {
        type: "llm:first_token:delivered",
        payload: {
          loop_name: "root",
          turn_id: "old-turn",
          first_token_delivery_ms: 18.5,
        },
      },
      { type: "llm:response:done", payload: { loop_name: "root", content: "当前轮" } },
    ])
    const oldTurn = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "old-turn",
    )
    const currentTurn = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "current-turn",
    )

    expect(oldTurn?.kind === "upsert" ? oldTurn.turn.first_token_delivery_ms : null).toBe(18.5)
    expect(
      currentTurn?.kind === "upsert" ? currentTurn.turn.first_token_delivery_ms : null,
    ).toBeNull()
  })

  it("失败或中断也从流结束事件得到完整流耗时", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "partial" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "部分", first_token_ms: 180 } },
      { type: "llm:content:done", payload: { loop_name: "root", first_token_ms: 180, stream_duration_ms: 420 } },
      { type: "chat:end", payload: { loop_name: "root", status: "interrupted" } },
    ])
    const latest = [...updates].reverse().find((update) => update.kind === "upsert")
    expect(latest?.kind === "upsert" ? latest.turn : null).toMatchObject({
      status: "interrupted",
      first_token_ms: 180,
      stream_duration_ms: 420,
    })
  })

  it("继续接受旧 created 事件承载的 arguments delta", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "legacy-turn" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "legacy-call",
          function: { name: "Write", arguments: "" },
        },
      },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "legacy-call",
          function: { name: "Write" },
          arguments_delta: "{}",
        },
      },
    ])
    const final = [...updates]
      .reverse()
      .find((update) => update.kind === "upsert" && update.turn.turn_id === "legacy-turn")
    if (!final || final.kind !== "upsert") throw new Error("missing legacy turn")
    expect(final.turn.tool_calls).toHaveLength(1)
    expect(final.turn.tool_calls[0]?.arguments).toBe("{}")
  })

  it("Context 不会认领真实用户消息的 optimistic render id", () => {
    const optimistic = makeTurn({
      turn_id: "local-user-request-1",
      kind: "message",
      role: "user",
    })
    const context = makeTurn({
      turn_id: "context-1",
      kind: "context",
      role: "user",
    })
    const confirmed = makeTurn({
      turn_id: "user-1",
      kind: "message",
      role: "user",
    })

    const [reconciledContext, reconciledUser] = reconcileOptimisticUserTurns(
      [optimistic],
      [context, confirmed],
    )

    expect(reconciledContext?.client_render_id).toBeUndefined()
    expect(reconciledUser?.client_render_id).toBe("local-user-request-1")
  })

  it("没有 token 增量时从完整响应构建文本", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "unstreamed-turn" } },
      {
        type: "llm:response:done",
        payload: { loop_name: "root", content: "一次性完整回复", tool_calls: [] },
      },
    ])
    const final = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "unstreamed-turn",
    )

    if (!final || final.kind !== "upsert") throw new Error("missing unstreamed turn")
    expect(final.turn.status).toBe("completed")
    expect(final.turn.blocks).toEqual([{ type: "text", content: "一次性完整回复" }])
  })

  it("完整响应不重排已流式构建的文本和思考块", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "ordered-turn" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "前半段" } },
      {
        type: "llm:thinking:delta",
        payload: { loop_name: "root", content: "中间思考" },
      },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "后半段" } },
      {
        type: "llm:response:done",
        payload: { loop_name: "root", content: "前半段后半段", tool_calls: [] },
      },
    ])
    const final = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "ordered-turn",
    )

    if (!final || final.kind !== "upsert") throw new Error("missing ordered turn")
    expect(final.turn.blocks.map((block) => [block.type, block.content])).toEqual([
      ["text", "前半段"],
      ["thinking", "中间思考"],
      ["text", "后半段"],
    ])
  })

  it("保留文本与多个工具调用的真实流式顺序", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "content-tools-turn" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "结论" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "前缀" } },
      {
        type: "llm:tool_call:created",
        payload: { loop_name: "root", id: "tool-b", function: { name: "Bash", arguments: "{}" } },
      },
      {
        type: "llm:tool_call:created",
        payload: { loop_name: "root", id: "tool-c", function: { name: "Read", arguments: "{}" } },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          content: "结论前缀",
          tool_calls: [
            { id: "tool-b", function: { name: "Bash", arguments: "{}" } },
            { id: "tool-c", function: { name: "Read", arguments: "{}" } },
          ],
        },
      },
    ])
    const final = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "content-tools-turn",
    )
    if (!final || final.kind !== "upsert") throw new Error("missing content/tools turn")
    expect(final.turn.blocks.map((block) => block.type)).toEqual(["text", "tool_use", "tool_use"])
    expect(final.turn.blocks.map((block) => block.tool_call_id)).toEqual([undefined, "tool-b", "tool-c"])
  })

  it("response done 清除已被响应修正移除的流式文本", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "patched-turn" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "<tool_call>raw</tool_call>" } },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          content: "",
          tool_calls: [{ id: "patched-tool", function: { name: "Write", arguments: "{}" } }],
        },
      },
    ])
    const final = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "patched-turn",
    )
    if (!final || final.kind !== "upsert") throw new Error("missing patched turn")
    expect(final.turn.blocks.map((block) => block.type)).toEqual(["tool_use"])
  })

  it("中断时使用语义通道补发的完整文本", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      {
        type: "loop:turn",
        payload: { loop_name: "root", turn_id: "interrupted-unstreamed-turn" },
      },
      {
        type: "llm:content:complete",
        payload: { loop_name: "root", content: "中断前已生成" },
      },
      { type: "chat:end", payload: { loop_name: "root", status: "interrupted" } },
    ])
    const final = updates.find(
      (update) =>
        update.kind === "upsert" && update.turn.turn_id === "interrupted-unstreamed-turn",
    )

    if (!final || final.kind !== "upsert") throw new Error("missing interrupted turn")
    expect(final.turn.status).toBe("interrupted")
    expect(final.turn.blocks).toEqual([{ type: "text", content: "中断前已生成" }])
  })

  it("重试流会清除上一次的文本和半截工具调用", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "retry-turn" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "第一次未完成" },
      },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "partial-call",
          function: { name: "Write", arguments: '{"file_path":' },
        },
      },
      { type: "llm:stream:reset", payload: { loop_name: "root" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "第二次已恢复" },
      },
      {
        type: "llm:response:done",
        payload: { loop_name: "root", content: "第二次已恢复" },
      },
    ])
    const final = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "retry-turn",
    )

    if (!final || final.kind !== "upsert") throw new Error("missing retried turn")
    expect(final.turn.tool_calls).toEqual([])
    expect(final.turn.blocks.map((block) => [block.type, block.content])).toEqual([
      ["text", "第二次已恢复"],
    ])
  })

  it("失败的流式 turn 不保留无法进入历史的半截工具调用", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "failed-turn" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "已经处理了一半" },
      },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "partial-call",
          function: { name: "Write", arguments: '{"file_path":' },
        },
      },
      { type: "chat:end", payload: { loop_name: "root", status: "failed" } },
    ])
    const final = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "failed-turn",
    )

    if (!final || final.kind !== "upsert") throw new Error("missing failed turn")
    expect(final.turn.status).toBe("failed")
    expect(final.turn.tool_calls).toEqual([])
    expect(final.turn.blocks.map((block) => block.type)).toEqual(["text"])
  })

  it("完整响应后的失败保留工具调用", () => {
    const complete = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "complete-turn" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "complete-call",
          function: { name: "Write", arguments: '{"file_path":"done.txt"}' },
        },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          tool_calls: [
            {
              id: "complete-call",
              function: { name: "Write", arguments: '{"file_path":"done.txt"}' },
            },
          ],
        },
      },
      { type: "chat:end", payload: { loop_name: "root", status: "failed" } },
    ])
    const completeFinal = complete.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "complete-turn",
    )
    if (!completeFinal || completeFinal.kind !== "upsert") {
      throw new Error("missing complete failed turn")
    }
    expect(completeFinal.turn.tool_calls.map((tool) => tool.id)).toEqual(["complete-call"])


  })

  it("分片工具结果完成后保留重组内容", () => {
    const builder = new ClientProjectionBuilder()
    const updates = builder.processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "tool-turn" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "read-1",
          function: { name: "Read", arguments: "{}" },
        },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          tool_calls: [{ id: "read-1", function: { name: "Read", arguments: "{}" } }],
        },
      },
      {
        type: "tool:result:delta",
        payload: { loop_name: "root", tool_call_id: "read-1", content: "stale stream" },
      },
      {
        type: "tool:result:delta",
        payload: {
          loop_name: "root",
          tool_call_id: "read-1",
          content: "large ",
          content_reset: true,
        },
      },
      {
        type: "tool:result:delta",
        payload: { loop_name: "root", tool_call_id: "read-1", content: "result" },
      },
      {
        type: "tool:result:done",
        payload: {
          loop_name: "root",
          tool_call_id: "read-1",
          content: "",
          content_from_deltas: true,
        },
      },
    ])
    const update = updates[updates.length - 1]
    if (!update || update.kind !== "upsert") throw new Error("missing streamed turn")

    expect(update.turn.tool_calls[0]?.result).toBe("large result")
    expect(update.turn.blocks.find((block) => block.type === "tool_result")?.content).toBe(
      "large result",
    )
  })

  it("REST 一次性加载与流式逐条推进产出等价 messages", () => {
    const [u1, a1, m1] = finalTurns()

    const restState = withTurns(createInitialSessionState("s1"), clone([u1, a1, m1]))

    let stream = createInitialSessionState("s1")
    stream = addUserMessage(stream, "帮我统计销售数据")
    stream = upsertTurn(stream, clone(u1))
    stream = upsertTurn(
      stream,
      makeTurn({ turn_id: "a1", sequence: 2, status: "streaming", blocks: [] }),
    )
    stream = upsertTurn(
      stream,
      makeTurn({
        sequence: 3,
        turn_id: "a1",
        status: "streaming",
        blocks: [thinkingBlock("先看有哪些文件")],
      }),
    )
    stream = upsertTurn(
      stream,
      makeTurn({
        sequence: 4,
        turn_id: "a1",
        status: "streaming",
        blocks: [thinkingBlock("先看有哪些文件"), textBlock("统计完成，")],
        tool_calls: [
          makeToolCall({
            id: "tc1",
            tool_name: "bash:Bash",
            arguments: '{"command":"ls"}',
            status: "pending",
          }),
        ],
      }),
    )
    stream = upsertTurn(stream, clone(a1))
    stream = upsertTurn(stream, clone(m1))

    expect(stream.messages.map(({ render_id: _renderId, ...message }) => message)).toEqual(
      restState.messages,
    )
    expect(stream.mode).toBe(restState.mode)
    expect(stream.activeCompaction).toEqual(restState.activeCompaction)
    expect(stream.agentLoops).toEqual(restState.agentLoops)

    expect(restState.messages.map((m) => [m.role, m.kind ?? "message"])).toEqual([
      ["user", "message"],
      ["assistant", "message"],
      ["assistant", "mode_change"],
    ])
  })


})

describe("平台注入消息的展示内容", () => {

  it("工具改动文件时 workspace_changed 带上相对路径，未知时不带", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      {
        type: "workspace:changed",
        payload: { loop_name: "root", tool_call_id: "w1", function: { name: "Edit" }, paths: ["docs/报告.md", "", 3] },
      },
      {
        type: "workspace:changed",
        payload: { loop_name: "root", tool_call_id: "b1", function: { name: "Bash" } },
      },
    ])
    const changes = updates.filter((update) => update.kind === "workspace_changed")
    expect(changes.map((update) => ("paths" in update ? update.paths : undefined))).toEqual([
      ["docs/报告.md"],
      undefined,
    ])
  })
})

describe("压缩降级为截断时的失败状态", () => {
  const errorEvent = {
    type: "compaction:error",
    payload: {
      loop_name: "root",
      compaction_id: "cmp-fb",
      reason: "摘要连续 3 次生成失败",
      fallback_applied: true,
    },
  }
  const endEvent = {
    type: "compaction:end",
    payload: {
      loop_name: "root",
      compaction_id: "cmp-fb",
      tokens_before: 100,
      tokens_after: 40,
      saved_ratio: 0.6,
      archived_count: 0,
      trigger: "auto",
    },
  }

  function lastCompactionTurn(updates: ReturnType<ClientProjectionBuilder["processBatch"]>) {
    const update = updates.find(
      (item) => item.kind === "upsert" && item.turn.compaction_id === "cmp-fb",
    )
    if (!update || update.kind !== "upsert") throw new Error("missing compaction turn")
    return update.turn
  }

  it("同一批到达时 end 不会把 error 覆盖成成功", () => {
    const turn = lastCompactionTurn(
      new ClientProjectionBuilder().processBatch([
        {
          type: "compaction:start",
          payload: { loop_name: "root", compaction_id: "cmp-fb", tokens_before: 100, trigger: "auto" },
        },
        errorEvent,
        endEvent,
      ]),
    )

    expect(turn.status).toBe("failed")
    expect(turn.failure_reason).toBe("摘要连续 3 次生成失败")
    expect(turn.fallback_applied).toBe(true)
    expect(turn.tokens_after).toBe(40)
  })

  it("分批到达时 end 同样不会覆盖", () => {
    const builder = new ClientProjectionBuilder()
    builder.processBatch([errorEvent])
    const turn = lastCompactionTurn(builder.processBatch([endEvent]))

    expect(turn.status).toBe("failed")
    expect(turn.failure_reason).toBe("摘要连续 3 次生成失败")
  })

  it("投影不透传事件里的未知字段，避免内部诊断信息渲染给业务用户", () => {
    const turn = lastCompactionTurn(
      new ClientProjectionBuilder().processBatch([
        {
          type: "compaction:error",
          payload: {
            ...errorEvent.payload,
            internal_debug_note: "Error code: 401 - invalid api key",
          },
        },
        endEvent,
      ]),
    )

    const rendered = JSON.stringify(turn)
    expect(rendered).not.toContain("401")
    expect(rendered).not.toContain("invalid api key")
  })

  it("下一轮压缩是新的 compaction_id，不受上一轮失败影响", () => {
    const builder = new ClientProjectionBuilder()
    builder.processBatch([errorEvent, endEvent])
    const updates = builder.processBatch([
      {
        type: "compaction:start",
        payload: { loop_name: "root", compaction_id: "cmp-next", tokens_before: 100, trigger: "auto" },
      },
      {
        type: "compaction:end",
        payload: {
          loop_name: "root",
          compaction_id: "cmp-next",
          tokens_before: 100,
          tokens_after: 30,
          archived_count: 1,
          trigger: "auto",
        },
      },
    ])
    const update = updates.find(
      (item) => item.kind === "upsert" && item.turn.compaction_id === "cmp-next",
    )
    if (!update || update.kind !== "upsert") throw new Error("missing next compaction turn")

    expect(update.turn.status).toBe("completed")
    expect(update.turn.failure_reason).toBeFalsy()
  })
})

it("临时根消息从本轮持久开始计时，重连快照以同一执行的终态替换", () => {
  const builder = new ClientProjectionBuilder()
  const started = "2026-11-26T10:00:00Z"
  const first = makeTurn({ turn_id: "first", chat_run: { run_id: "r1", loop_id: "root", scope: "chat", status: "completed", duration_ms: 1204 } })
  builder._seedTurns([first])
  const updates = builder.processBatch([
    { type: "loop:turn", payload: { turn_id: "second", chat_run_id: "r2", run_started_at: started } },
    { type: "llm:content:delta", payload: { content: "答" } },
  ])
  const latest = updates.at(-1)
  if (latest?.kind !== "upsert") throw new Error("missing streamed turn")
  const streaming = withTurns(createInitialSessionState("s"), [first, latest.turn])
  expect(streaming.messages.at(-1)?.chat_run).toMatchObject({ run_id: "r2", started_at: started, status: "incomplete" })
  const settled = makeTurn({ turn_id: "second", chat_run: { run_id: "r2", scope: "chat", loop_id: "root", status: "completed", duration_ms: 7926, started_at: started } })
  expect(withTurns(streaming, [first, settled]).messages.map(m => m.chat_run?.duration_ms)).toEqual([1204, 7926])
})

import { describe, expect, it } from "vitest"
import { contextProjectionData, getContextDisplayState } from "../src/schemas/context"
import {
  addUserMessage,
  applyTurnPatch,
  createInitialSessionState,
  reconcileOptimisticUserTurns,
  upsertTurn,
  withTurns,
} from "../src/session/state"
import type { TurnProjection } from "../src/schemas/projection"
import { ClientProjectionBuilder } from "../src/shared/projection"
import { makePatch, makeToolCall, makeTurn, textBlock, thinkingBlock } from "./factories"

/**
 * 流式/历史一致性：同一组 turn 数据，REST 历史一次性 withTurns 与
 * 流式逐条 upsertTurn/applyTurnPatch，最终物化出的 messages 必须等价。
 */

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

// 深拷贝 turn，隔离两条通道的对象引用（物化层有 WeakMap 缓存）
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

describe("双通道等价性", () => {
  it("tool_bridge 的流式与历史投影保留同一个 canonical delivery id", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "bridge-owner" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "tool-1",
          function: { name: "map", arguments: "{}" },
        },
      },
      {
        type: "loop:tool_bridge",
        payload: {
          loop_name: "root",
          tool_call_id: "tool-1",
          delivery_id: "bridge-delivery-1",
          bridge: { action: "map.add", payload: { id: 1 } },
        },
      },
    ])
    const live = [...updates].reverse().find((update) => update.kind === "upsert")

    const { projectHistory } = await import("../src/shared/projection/history")
    const [history] = projectHistory([
      {
        id: "bridge-owner",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "tool-1", function: { name: "map", arguments: "{}" } }],
        },
      },
      {
        id: "bridge-delivery-1",
        kind: "tool_bridge",
        loop_name: "root",
        data: {
          tool_call_id: "tool-1",
          bridge: { action: "map.add", payload: { id: 1 } },
        },
      },
    ] as never)

    expect(live?.kind === "upsert" ? live.turn.blocks.at(-1) : null).toMatchObject({
      type: "tool_bridge",
      delivery_id: "bridge-delivery-1",
    })
    expect(history?.blocks.at(-1)).toMatchObject({
      type: "tool_bridge",
      delivery_id: "bridge-delivery-1",
    })
  })

  it("standalone 或 missing-owner tool_bridge 在 live/history/projected 三通道都不污染展示", async () => {
    const liveUpdates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "assistant-1" } },
      {
        type: "loop:tool_bridge",
        payload: {
          loop_name: "root",
          delivery_id: "standalone-command-1",
          bridge: { action: "map.reset" },
        },
      },
      {
        type: "loop:tool_bridge",
        payload: {
          loop_name: "root",
          tool_call_id: "missing-tool",
          delivery_id: "missing-owner-command-1",
          bridge: { action: "map.zoom" },
        },
      },
    ])
    const live = [...liveUpdates].reverse().find((update) => update.kind === "upsert")

    const { projectHistory } = await import("../src/shared/projection/history")
    const [history] = projectHistory([
      {
        id: "assistant-1",
        kind: "message",
        loop_name: "root",
        message: { role: "assistant", content: "完成" },
      },
      {
        id: "standalone-command-1",
        kind: "tool_bridge",
        loop_name: "root",
        data: { bridge: { action: "map.reset" } },
      },
      {
        id: "missing-owner-command-1",
        kind: "tool_bridge",
        loop_name: "root",
        data: { tool_call_id: "missing-tool", bridge: { action: "map.zoom" } },
      },
    ] as never)
    const projected = makeTurn({
      turn_id: "assistant-1",
      blocks: [textBlock("完成")],
    })

    expect(live?.kind === "upsert" ? live.turn.blocks : []).not.toContainEqual(
      expect.objectContaining({ type: "tool_bridge" }),
    )
    expect(history?.blocks).not.toContainEqual(expect.objectContaining({ type: "tool_bridge" }))
    expect(projected.blocks).not.toContainEqual(expect.objectContaining({ type: "tool_bridge" }))
  })

  it("保留首 token 与流式阶段的真实耗时", async () => {
    const builder = new ClientProjectionBuilder()
    const updates = builder.processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "timed" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "好", first_token_ms: 240, first_token_delivery_ms: 18.5 },
      },
      {
        type: "llm:response:done",
        payload: { loop_name: "root", content: "好", first_token_ms: 240, stream_duration_ms: 760 },
      },
    ])
    const live = [...updates].reverse().find((update) => update.kind === "upsert")
    expect(live?.kind === "upsert" ? live.turn : null).toMatchObject({
      first_token_ms: 240,
      stream_duration_ms: 760,
      first_token_delivery_ms: 18.5,
    })

    const { projectHistory } = await import("../src/shared/projection/history")
    const [history] = projectHistory([
      {
        id: "timed",
        kind: "message",
        loop_name: "root",
        timestamp: "2026-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: "好",
          _first_token_ms: 240,
          _stream_duration_ms: 760,
        },
      },
      {
        id: "timing",
        kind: "turn_timing",
        loop_name: "root",
        data: { turn_id: "timed", first_token_delivery_ms: 18.5 },
      },
    ])
    expect(history).toMatchObject({
      first_token_ms: 240,
      stream_duration_ms: 760,
      first_token_delivery_ms: 18.5,
    })
  })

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

  it("失败的半截工具调用在流式与历史中都不会恢复成待执行", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "failed-tool" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "已经处理了一半", first_token_ms: 180 },
      },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "partial-call",
          function: { name: "Write", arguments: '{"file_path":' },
        },
      },
      {
        type: "llm:content:done",
        payload: { loop_name: "root", first_token_ms: 180, stream_duration_ms: 420 },
      },
      { type: "chat:end", payload: { loop_name: "root", status: "failed" } },
    ])
    const streamed = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "failed-tool",
    )

    const { projectHistory } = await import("../src/shared/projection/history")
    const [historical] = projectHistory([{
      id: "failed-tool",
      kind: "message",
      loop_name: "root",
      message: {
        role: "assistant",
        content: "已经处理了一半",
        _blocks: [
          { type: "text", text: "已经处理了一半" },
          { type: "tool_call", id: "partial-call", name: "Write", arguments: '{"file_path":' },
        ],
        tool_calls: [
          { id: "partial-call", function: { name: "Write", arguments: '{"file_path":' } },
        ],
        _error: true,
        _first_token_ms: 180,
        _stream_duration_ms: 420,
      },
    }])

    if (!streamed || streamed.kind !== "upsert") throw new Error("missing failed turn")
    expect(streamed.turn).toMatchObject({
      status: "failed",
      blocks: [{ type: "text", content: "已经处理了一半" }],
      tool_calls: [],
      first_token_ms: 180,
      stream_duration_ms: 420,
    })
    expect(historical).toMatchObject({
      status: "failed",
      blocks: streamed.turn.blocks,
      tool_calls: streamed.turn.tool_calls,
      first_token_ms: streamed.turn.first_token_ms,
      stream_duration_ms: streamed.turn.stream_duration_ms,
    })
  })

  it("实时与历史都保留运行时确认的工具并发事实", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "parallel-tools" } },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          tool_calls: [{ id: "agent-1", function: { name: "fork:Agent", arguments: "{}" } }],
        },
      },
      {
        type: "tool:result:done",
        payload: {
          loop_name: "root",
          tool_call_id: "agent-1",
          content: "done",
          duration_ms: 300,
          ran_in_parallel: true,
        },
      },
    ])
    const live = [...updates].reverse().find((update) => update.kind === "upsert")
    const { projectHistory } = await import("../src/shared/projection/history")
    const [history] = projectHistory([
      {
        id: "parallel-tools",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "agent-1", function: { name: "fork:Agent", arguments: "{}" } }],
        },
      },
      {
        id: "parallel-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "agent-1",
          content: "done",
          _duration_ms: 300,
          _ran_in_parallel: true,
        },
      },
    ])

    expect(live?.kind === "upsert" ? live.turn.tool_calls[0] : null).toMatchObject({
      duration_ms: 300,
      ran_in_parallel: true,
    })
    expect(history.tool_calls[0]).toMatchObject({
      duration_ms: 300,
      ran_in_parallel: true,
    })
  })

  it("工具展示名在实时、历史回填和旧历史回落中保持一致", async () => {
    const live = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "call-1",
          display_name: "执行命令",
          function: { name: "Bash", arguments: "{}" },
        },
      },
    ])
    const liveTurn = [...live].reverse().find((update) => update.kind === "upsert")
    const { projectHistory } = await import("../src/shared/projection/history")
    const history = projectHistory([
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-1",
              display_name: "执行命令",
              function: { name: "Bash", arguments: "{}" },
            },
          ],
        },
      },
    ])
    const legacy = projectHistory([
      {
        id: "legacy-a1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "legacy-call", function: { name: "Bash", arguments: "{}" } }],
        },
      },
    ])

    if (!liveTurn || liveTurn.kind !== "upsert") throw new Error("missing live tool turn")
    expect(liveTurn.turn.tool_calls[0].display_name).toBe("执行命令")
    expect(history[0].tool_calls[0].display_name).toBe("执行命令")
    expect(legacy[0].tool_calls[0].display_name).toBe("Bash")
  })

  it("独立 arguments delta 与历史完整参数生成相同工具调用", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "tool-args-turn" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          index: 0,
          id: "call-1",
          function: { name: "Write", arguments: "" },
        },
      },
      ...['{"file_path":', '"demo.py"}'].map((arguments_delta) => ({
        type: "llm:tool_call:arguments:delta",
        payload: {
          loop_name: "root",
          index: 0,
          id: "call-1",
          function: { name: "Write" },
          arguments_delta,
        },
      })),
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          tool_calls: [
            {
              id: "call-1",
              function: { name: "Write", arguments: '{"file_path":"demo.py"}' },
            },
          ],
        },
      },
    ])
    const streamed = [...updates]
      .reverse()
      .find((update) => update.kind === "upsert" && update.turn.turn_id === "tool-args-turn")
    if (!streamed || streamed.kind !== "upsert") throw new Error("missing streamed turn")

    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([
      {
        id: "tool-args-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-1",
              function: { name: "Write", arguments: '{"file_path":"demo.py"}' },
            },
          ],
        },
      },
    ] as never)[0]

    expect(streamed.turn.tool_calls[0]).toMatchObject({
      id: historical?.tool_calls[0]?.id,
      tool_name: historical?.tool_calls[0]?.tool_name,
      arguments: historical?.tool_calls[0]?.arguments,
    })
    expect(streamed.turn.tool_calls).toHaveLength(1)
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

  it("Context 实时事件与 REST 历史生成深度相同的 projection", async () => {
    const entry = {
      id: "context-1",
      kind: "context",
      loop_name: "root",
      source: {
        kind: "skill-catalog",
        form: "instructions",
        key: "baseline",
        version: 1,
      },
      data: {
        contribution_name: "skill-catalog",
        order: 100,
        action: "published",
        revision: "sha256:context-1",
        display: {
          title: "可用能力",
          summary: "已更新本次可用能力",
          sources: [{ scope: "workspace", adopted: true }],
        },
      },
      message: {
        role: "user",
        content: "<available_skills>\n<skill>spreadsheet</skill>\n</available_skills>",
      },
    }
    const streamed = new ClientProjectionBuilder().processBatch([
      { type: "context:entry", payload: { loop_name: "root", entry } },
    ])
    const update = streamed.find((item) => item.kind === "upsert")
    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([entry])

    if (!update || update.kind !== "upsert") throw new Error("missing Context turn")
    expect(update.turn).toEqual(historical[0])
    expect(update.turn).toMatchObject({
      kind: "context",
      role: "system",
      blocks: [],
      context_kind: "skill-catalog",
      context_action: "published",
      display_title: "可用能力",
      context_content: "<available_skills>\n<skill>spreadsheet</skill>\n</available_skills>",
    })
  })

  it.each([
    ["agent-instructions", "instructions", "published", "项目说明"],
    ["skill-catalog", "catalog", "retained", "可用能力"],
    ["runtime-context", "snapshot", "removed", "当前工作环境"],
  ])(
    "Context parity 矩阵：%s/%s 不因刷新或重复 raw event 产生重复卡片",
    async (kind, form, action, title) => {
      const entry = {
        id: `context-${kind}`,
        kind: "context",
        loop_name: "root",
        source: { kind, form, key: "matrix", version: 1 },
        data: {
          contribution_name: kind,
          order: kind === "agent-instructions" ? 100 : kind === "skill-catalog" ? 200 : 300,
          action,
          revision: `sha256:${kind}`,
          display: { title, summary: "业务可见摘要", sources: [{ scope: "workspace" }] },
        },
      }
      const raw = { type: "context:entry", payload: { loop_name: "root", entry } }
      const live = new ClientProjectionBuilder()
        .processBatch([raw])
        .filter((update) => update.kind === "upsert")
      const duplicate = new ClientProjectionBuilder()
        .processBatch([raw, raw])
        .filter((update) => update.kind === "upsert")
      const { projectHistory } = await import("../src/shared/projection/history")
      const historical = projectHistory([entry])

      expect(live).toHaveLength(1)
      expect(live[0]?.kind === "upsert" ? live[0].turn : null).toEqual(historical[0])
      expect(live[0]?.kind === "upsert" ? live[0].turn.context_action : null).toBe(action)
      expect(duplicate).toHaveLength(1)
      if (live[0]?.kind === "upsert") {
        const displayData = contextProjectionData(live[0].turn)
        if (!displayData) throw new Error("missing Context display data")
        const display = getContextDisplayState(displayData)
        expect(JSON.stringify(display)).not.toMatch(/source\.kind|revision|workspace_path/)
      }
    },
  )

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
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "lite-turn" } },
      {
        type: "llm:response:done",
        payload: { loop_name: "root", content: "一次性完整回复", tool_calls: [] },
      },
    ])
    const final = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "lite-turn",
    )

    if (!final || final.kind !== "upsert") throw new Error("missing lite turn")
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

  it("tool-first 消息在历史重载后保持流式顺序", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "tool-first-turn" } },
      {
        type: "llm:tool_call:created",
        payload: { loop_name: "root", id: "tool-first", function: { name: "Bash", arguments: "{}" } },
      },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "工具后的说明" } },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          content: "工具后的说明",
          tool_calls: [{ id: "tool-first", function: { name: "Bash", arguments: "{}" } }],
        },
      },
    ])
    const streamed = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "tool-first-turn",
    )
    const { projectHistory } = await import("../src/shared/projection/history")
    const [historical] = projectHistory([{
      id: "tool-first-turn",
      kind: "message",
      loop_name: "root",
      message: {
        role: "assistant",
        content: "工具后的说明",
        _blocks: [
          { type: "tool_call", id: "tool-first", name: "Bash", arguments: "{}" },
          { type: "text", text: "工具后的说明" },
        ],
        tool_calls: [{ id: "tool-first", function: { name: "Bash", arguments: "{}" } }],
      },
    }])

    if (!streamed || streamed.kind !== "upsert") throw new Error("missing tool-first turn")
    expect(streamed.turn.blocks.map((block) => block.type)).toEqual(["tool_use", "text"])
    expect(historical.blocks).toEqual(streamed.turn.blocks)
  })

  it("历史 tool_ui 标记为 archived，避免刷新重新读取 resourceUri", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const [historical] = projectHistory([
      {
        id: "assistant-ui",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call-ui", function: { name: "MCP", arguments: "{}" } }],
        },
      },
      {
        id: "ui-history",
        kind: "tool_ui",
        loop_name: "root",
        data: {
          tool_call_id: "call-ui",
          ui: {
            resourceHTML: "<main>archived</main>",
            resourceUri: "ui://server/card",
            target: "inline",
            height: 240,
          },
        },
      },
    ])

    expect(historical.blocks.find((block) => block.type === "tool_ui")?.content).toMatchObject({
      archived: true,
      resourceHTML: "<main>archived</main>",
      resourceUri: "ui://server/card",
    })
  })

  it("历史文件引用保留当前文件语义，不被转换成没有正文的归档卡片", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const { isToolUiCard, resolveToolUiCardContent } = await import("../src/shared/tool-ui-card")
    const ui = { target: "preview", height: 240, sourcePath: "/work/report.html" }
    const [historical] = projectHistory([
      { id: "assistant-file", kind: "message", loop_name: "root", message: {
        role: "assistant", content: "",
        tool_calls: [{ id: "call-file", function: { name: "Bash", arguments: "{}" } }],
      } },
      { id: "file-ui", kind: "tool_ui", loop_name: "root", data: { tool_call_id: "call-file", ui } },
    ])
    const card = historical.blocks.find((block) => block.type === "tool_ui")?.content
    expect(card).toEqual(ui)
    expect(isToolUiCard(card)).toBe(true)
    if (isToolUiCard(card)) expect(resolveToolUiCardContent(card)?.type).toBe("resource-file")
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

  it("response done 按修正后的块顺序拆分工具两侧正文", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "patched-order-turn" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "开始<tool_call>raw</tool_call>完成后" },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          content: "开始完成后",
          tool_calls: [{ id: "patched-tool", function: { name: "Write", arguments: "{}" } }],
          response_blocks: [
            { type: "text", text: "开始" },
            { type: "tool_call", id: "patched-tool", name: "Write", arguments: "{}" },
            { type: "text", text: "完成后" },
          ],
        },
      },
    ])
    const final = [...updates].reverse().find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "patched-order-turn",
    )
    if (!final || final.kind !== "upsert") throw new Error("missing patched order turn")
    expect(final.turn.blocks.map((block) => block.type)).toEqual(["text", "tool_use", "text"])
    expect(final.turn.blocks.map((block) => block.content)).toEqual(["开始", "{}", "完成后"])

    const { projectHistory } = await import("../src/shared/projection/history")
    const [historical] = projectHistory([{
      id: "patched-order-turn",
      kind: "message",
      loop_name: "root",
      message: {
        role: "assistant",
        content: "开始完成后",
        _blocks: [
          { type: "text", text: "开始" },
          { type: "tool_call", id: "patched-tool", name: "Write", arguments: "{}" },
          { type: "text", text: "完成后" },
        ],
        tool_calls: [{ id: "patched-tool", function: { name: "Write", arguments: "{}" } }],
      },
    }])
    expect(historical.blocks).toEqual(final.turn.blocks)
  })

  it("中断时使用语义通道补发的完整文本", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      {
        type: "loop:turn",
        payload: { loop_name: "root", turn_id: "interrupted-lite-turn" },
      },
      {
        type: "llm:content:complete",
        payload: { loop_name: "root", content: "中断前已生成" },
      },
      { type: "chat:end", payload: { loop_name: "root", status: "interrupted" } },
    ])
    const final = updates.find(
      (update) =>
        update.kind === "upsert" && update.turn.turn_id === "interrupted-lite-turn",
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

  it("完整响应后的失败保留工具调用，子智能体断流则移除半截工具调用", () => {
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

    const child = new ClientProjectionBuilder().processBatch([
      {
        type: "loop:turn",
        payload: { loop_name: "agent:child", turn_id: "child-turn" },
      },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "agent:child",
          id: "partial-call",
          function: { name: "Write", arguments: '{"file_path":' },
        },
      },
      {
        type: "agent:end",
        payload: { loop_name: "agent:child", ok: false, error: "断流" },
      },
    ])
    const childFinal = child.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "child-turn",
    )
    if (!childFinal || childFinal.kind !== "upsert") {
      throw new Error("missing child failed turn")
    }
    expect(childFinal.turn.tool_calls).toEqual([])
    expect(childFinal.turn.blocks.map((block) => block.type)).toEqual([
      "system_notification",
    ])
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

    // 通道一：REST 历史
    const restState = withTurns(createInitialSessionState("s1"), clone([u1, a1, m1]))

    // 通道二：流式
    let stream = createInitialSessionState("s1")
    // 1. 用户发送 → 乐观 turn
    stream = addUserMessage(stream, "帮我统计销售数据")
    // 2. turn:start 服务端 user turn 替换乐观 turn
    stream = upsertTurn(stream, clone(u1))
    // 3. turn:start assistant streaming（空内容）
    stream = upsertTurn(
      stream,
      makeTurn({ turn_id: "a1", sequence: 2, status: "streaming", blocks: [] }),
    )
    // 4. turn:patch 逐步补内容（envelope sequence 全局递增）
    stream = applyTurnPatch(
      stream,
      makePatch(
        makeTurn({
          turn_id: "a1",
          status: "streaming",
          blocks: [thinkingBlock("先看有哪些文件")],
        }),
        3,
      ),
    )
    stream = applyTurnPatch(
      stream,
      makePatch(
        makeTurn({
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
        4,
      ),
    )
    // 5. turn:end 最终 assistant turn（服务端 sequence 与历史一致）
    stream = upsertTurn(stream, clone(a1))
    // 6. mode_change turn
    stream = upsertTurn(stream, clone(m1))

    // render_id 只属于当前客户端的乐观合流身份，不是服务端历史语义的一部分。
    expect(stream.messages.map(({ render_id: _renderId, ...message }) => message)).toEqual(
      restState.messages,
    )
    expect(stream.mode).toBe(restState.mode)
    expect(stream.activeCompaction).toEqual(restState.activeCompaction)
    expect(stream.agentLoops).toEqual(restState.agentLoops)

    // 双方均物化出 3 条消息：user / assistant(带工具) / mode_change
    expect(restState.messages.map((m) => [m.role, m.kind ?? "message"])).toEqual([
      ["user", "message"],
      ["assistant", "message"],
      ["assistant", "mode_change"],
    ])
  })

  it("乱序 patch（旧 sequence 后到）不影响与历史通道的等价性", () => {
    const [u1, a1] = finalTurns()
    const restState = withTurns(createInitialSessionState("s1"), clone([u1, a1]))

    let stream = createInitialSessionState("s1")
    stream = upsertTurn(stream, clone(u1))
    stream = upsertTurn(
      stream,
      makeTurn({ turn_id: "a1", sequence: 2, status: "streaming", blocks: [] }),
    )
    stream = applyTurnPatch(
      stream,
      makePatch(
        makeTurn({ turn_id: "a1", status: "streaming", blocks: [textBlock("统计完成，共 3 个文件。")] }),
        4,
      ),
    )
    // 旧 sequence 的 patch 迟到，应被丢弃
    stream = applyTurnPatch(
      stream,
      makePatch(makeTurn({ turn_id: "a1", status: "streaming", blocks: [textBlock("统计")] }), 3),
    )
    stream = upsertTurn(stream, clone(a1))

    expect(stream.messages).toEqual(restState.messages)
  })
})

describe("中断状态的双通道等价性", () => {
  it("历史加载保留流式中断状态", async () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "未完成的回答" },
      },
      { type: "chat:end", payload: { loop_name: "root", status: "interrupted" } },
    ])
    const streamed = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "a1",
    )
    if (!streamed || streamed.kind !== "upsert") {
      throw new Error("missing interrupted streamed turn")
    }

    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "未完成的回答",
          _interrupted: true,
        },
      },
    ] as never)[0]

    expect(streamed.turn.status).toBe("interrupted")
    expect(historical?.status).toBe(streamed.turn.status)
  })
})

describe("平台注入消息的展示内容", () => {
  it("历史加载时用户消息优先 _display_content（防内部初始化提示泄露）", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const turns = projectHistory([
      {
        id: "u1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "user",
          content: "内部初始化提示词（含项目仓库路径与角色指令）",
          _display_content: "用户输入",
        },
      },
    ] as never)

    expect(turns[0]?.blocks).toEqual([{ type: "text", content: "用户输入" }])
  })

  it("工作目录切换的流式与历史通知内容一致", async () => {
    const change = {
      from: "/root/智能助手工作空间/s1",
      to: "/root/projects/customer-portal",
      copy_current_files: true,
      source: "tool:CD",
      tool_call_id: "call_cd",
      files_copied: 3,
    }
    const updates = new ClientProjectionBuilder().processBatch([
      {
        type: "workspace:changed",
        payload: {
          loop_name: "root",
          tool_call_id: "call_cd",
          function: { name: "CD" },
          workspace_change: change,
        },
      },
    ])
    const streamed = updates.find((update) => update.kind === "upsert")
    if (!streamed || streamed.kind !== "upsert") {
      throw new Error("missing streamed workspace notification")
    }

    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([
      {
        id: streamed.turn.turn_id,
        kind: "workspace_change",
        loop_name: "root",
        data: change,
      },
    ] as never)[0]

    expect(streamed.turn.blocks).toEqual(historical?.blocks)
    expect(streamed.turn.kind).toBe(historical?.kind)
    expect(streamed.turn.status).toBe(historical?.status)
  })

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

describe("回答后整理实时与历史一致性", () => {
  it("只有评分资格而没有小结、建议或产物时两条通道仍保留当前结果", async () => {
    const followup = {
      assistant_entry_id: "a1",
      recaption: "",
      suggestions: [],
      final_artifacts: [],
      feedback_eligible: true,
      feedback_scope: "latest_result",
    }
    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: { role: "assistant", content: "工作已经完成" },
      },
      {
        id: "post-chat-followup:a1",
        kind: "post_chat_followup",
        loop_name: "root",
        data: followup,
      },
    ] as never)
    const historicalFollowup = historical[0]?.post_chat_followup
    const builder = new ClientProjectionBuilder()
    builder._seedTurns(historical.map((turn) => ({ ...turn, post_chat_followup: undefined })))
    const update = builder
      .processBatch([{ type: "session:post_chat_followup", payload: followup }])
      .find((item) => item.kind === "upsert")

    expect(update?.kind === "upsert" ? update.turn.post_chat_followup : null).toEqual(
      historicalFollowup,
    )
    expect(historicalFollowup?.feedback_eligible).toBe(true)
  })

  it("JSONL 和实时事件只附加到当前助手回答", async () => {
    const followup = {
      assistant_entry_id: "a1",
      recaption: "分析已经完成，主要问题是续费率下降",
      suggestions: ["查看分群数据", "继续分析原因", "导出完整报告"],
      feedback_eligible: true,
      feedback_scope: "latest_result",
    }
    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([
      {
        id: "u1",
        kind: "message",
        loop_name: "root",
        message: { role: "user", content: "分析数据" },
      },
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: { role: "assistant", content: "完整分析" },
      },
      {
        id: "post-chat-followup:a1",
        kind: "post_chat_followup",
        loop_name: "root",
        data: followup,
      },
    ] as never)

    type FollowupTurn = TurnProjection & { post_chat_followup?: typeof followup }
    const historicalAssistant = historical.find(
      (turn) => turn.turn_id === "a1",
    ) as FollowupTurn | undefined
    const builder = new ClientProjectionBuilder()
    builder._seedTurns(
      historical.map((turn) => ({ ...turn, post_chat_followup: undefined })),
    )
    const streamed = builder.processBatch([
      {
        type: "session:post_chat_followup",
        payload: followup,
      },
    ])
    const update = streamed.find((item) => item.kind === "upsert")
    if (!update || update.kind !== "upsert") {
      throw new Error("missing follow-up projection")
    }

    expect((update.turn as FollowupTurn).post_chat_followup).toEqual(
      historicalAssistant?.post_chat_followup,
    )
    expect(historicalAssistant?.post_chat_followup).toMatchObject({
      feedback_eligible: true,
      feedback_scope: "latest_result",
    })
  })

  it("产物卡片两条通道一致，打不开的目标被丢掉", async () => {
    // recaption 和 suggestions 都为空：只有产物时这条小结也要留下来。
    const followup = {
      assistant_entry_id: "a1",
      recaption: "",
      suggestions: [],
      final_artifacts: [
        // 绝对路径要留着：项目会话的工作目录用业务名称，取文件那一层认它。
        { kind: "file", target: "/root/年度经营/报告.md", label: "年度总结" },
        { kind: "link", target: "https://demo.example.com/app", label: "在线演示" },
        { kind: "file", target: "明细.xlsx", label: "数据明细" },
        { kind: "file", target: "演示.mp4", label: "演示视频" },
        { kind: "file", target: "../别的会话/x.md", label: "越界" },
      ],
    }
    const { projectHistory } = await import("../src/shared/projection/history")
    const historical = projectHistory([
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: { role: "assistant", content: "完整分析" },
      },
      {
        id: "post-chat-followup:a1",
        kind: "post_chat_followup",
        loop_name: "root",
        data: followup,
      },
    ] as never)

    type FollowupTurn = TurnProjection & {
      post_chat_followup?: { final_artifacts: unknown[] }
    }
    const historicalAssistant = historical.find(
      (turn) => turn.turn_id === "a1",
    ) as FollowupTurn | undefined
    expect(historicalAssistant?.post_chat_followup?.final_artifacts).toEqual([
      { kind: "file", target: "/root/年度经营/报告.md", label: "年度总结" },
      { kind: "link", target: "https://demo.example.com/app", label: "在线演示" },
      { kind: "file", target: "明细.xlsx", label: "数据明细" },
      { kind: "file", target: "演示.mp4", label: "演示视频" },
    ])

    const builder = new ClientProjectionBuilder()
    builder._seedTurns(
      historical.map((turn) => ({ ...turn, post_chat_followup: undefined })),
    )
    const update = builder
      .processBatch([{ type: "session:post_chat_followup", payload: followup }])
      .find((item) => item.kind === "upsert")
    if (!update || update.kind !== "upsert") {
      throw new Error("missing follow-up projection")
    }
    expect((update.turn as FollowupTurn).post_chat_followup).toEqual(
      historicalAssistant?.post_chat_followup,
    )
  })

  it("后续用户消息会清除历史结果并拒绝迟到事件", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    type FollowupTurn = TurnProjection & {
      post_chat_followup?: unknown
    }
    const turns = projectHistory([
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: { role: "assistant", content: "完整回答" },
      },
      {
        id: "u2",
        kind: "message",
        loop_name: "root",
        message: { role: "user", content: "继续" },
      },
      {
        id: "f1",
        kind: "post_chat_followup",
        loop_name: "root",
        data: {
          assistant_entry_id: "a1",
          recaption: "旧结果",
          suggestions: ["一", "二", "三"],
        },
      },
    ])
    expect((turns[0] as FollowupTurn).post_chat_followup).toBeUndefined()

    const builder = new ClientProjectionBuilder()
    builder._seedTurns(turns)
    expect(
      builder.processBatch([
        {
          type: "session:post_chat_followup",
          payload: {
            assistant_entry_id: "a1",
            recaption: "迟到结果",
            suggestions: ["一", "二", "三"],
          },
        },
      ]),
    ).toEqual([])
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
    // end 的统计信息仍要合并进来，卡片才有 token 数可显示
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

describe("提问卡片的流式与历史一致性", () => {
  const questions = [
    {
      question: "您想测试哪个页面的按钮？",
      options: [
        { label: "我浏览器里打开的网页", description: "需要已安装浏览器插件" },
        { label: "本地前端项目页面", description: "工作区里的项目" },
      ],
    },
  ]
  const toolName = "builtin:AskUserQuestion"
  const toolResult = JSON.stringify({ questions })

  /** 一次未作答的提问在历史里留下的记录：assistant 的 tool_call + tool 结果消息。 */
  function pausedEntries() {
    return [
      {
        id: "u1",
        kind: "message",
        loop_name: "root",
        message: { role: "user", content: "测试按钮能正常点击么" },
      },
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_1",
              function: {
                name: toolName,
                arguments: JSON.stringify({ description: "", questions }),
              },
            },
          ],
        },
      },
      {
        id: "t1",
        kind: "message",
        loop_name: "root",
        message: { role: "tool", tool_call_id: "call_1", content: toolResult },
      },
    ]
  }

  function askToolCall(turns: TurnProjection[]) {
    return turns
      .find((turn) => turn.turn_id === "a1")
      ?.tool_calls.find((toolCall) => toolCall.id === "call_1")
  }

  it("未作答的提问重建后仍是待作答（否则选项会渲染成已选完且点不动）", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")

    expect(askToolCall(projectHistory(pausedEntries() as never))?.status).toBe("awaiting_answer")
  })

  it("已作答的提问重建后是已完成", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const turns = projectHistory([
      ...pausedEntries(),
      {
        id: "ans1",
        kind: "ask_user_answer",
        loop_name: "root",
        data: { tool_call_id: "call_1", selections: { 0: [0] }, custom: {} },
      },
    ] as never)

    expect(askToolCall(turns)?.status).toBe("done")
  })

  it("只有最后一次提问待作答，之前答过的保持已完成", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const turns = projectHistory([
      ...pausedEntries(),
      {
        id: "ans1",
        kind: "ask_user_answer",
        loop_name: "root",
        data: { tool_call_id: "call_1", selections: { 0: [0] }, custom: {} },
      },
      {
        id: "a2",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_2",
              function: {
                name: toolName,
                arguments: JSON.stringify({ description: "", questions }),
              },
            },
          ],
        },
      },
      {
        id: "t2",
        kind: "message",
        loop_name: "root",
        message: { role: "tool", tool_call_id: "call_2", content: toolResult },
      },
    ] as never)

    expect(askToolCall(turns)?.status).toBe("done")
    expect(
      turns
        .find((turn) => turn.turn_id === "a2")
        ?.tool_calls.find((toolCall) => toolCall.id === "call_2")?.status,
    ).toBe("awaiting_answer")
  })

  it("用户改用文字回复后提问不再回到待作答", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const turns = projectHistory([
      ...pausedEntries(),
      {
        id: "u2",
        kind: "message",
        loop_name: "root",
        message: { role: "user", content: "第一个" },
      },
    ] as never)

    expect(askToolCall(turns)?.status).not.toBe("awaiting_answer")
  })

  it("流式暂停与历史重建算出同一个提问状态", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
      {
        type: "chat:end",
        payload: {
          loop_name: "root",
          status: "paused",
          pause_tool_data: {
            name: toolName,
            tool_call_id: "call_1",
            arguments: { description: "", questions },
          },
        },
      },
    ])
    const upserts = updates.filter((update) => update.kind === "upsert")
    const streamed = upserts[upserts.length - 1]
    if (!streamed || streamed.kind !== "upsert") throw new Error("missing paused turn")

    const streamedToolCall = streamed.turn.tool_calls.find((item) => item.id === "call_1")
    const historicalToolCall = askToolCall(projectHistory(pausedEntries() as never))

    expect(streamedToolCall?.status).toBe("awaiting_answer")
    expect(historicalToolCall?.status).toBe(streamedToolCall?.status)
    expect(historicalToolCall?.result).toBe(streamedToolCall?.result)
  })

  it.each([
    ["缺少 question", { questions: [{ options: [{ label: "继续", description: "继续执行" }] }] }],
    ["缺少 options", { questions: [{ question: "是否继续？" }] }],
    [
      "questions 中误放 option 对象",
      { questions: [{ label: "继续", description: "继续执行" }] },
    ],
  ])("历史回放保留%s的原始参数和错误结果", async (_label, argumentsValue) => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const invalidResult = JSON.stringify({
      error: "第 1 个问题缺少问题文本",
      error_code: "invalid_questions",
    })
    const turns = projectHistory([
      {
        id: "invalid-assistant",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "invalid-call",
              function: { name: toolName, arguments: JSON.stringify(argumentsValue) },
            },
          ],
        },
      },
      {
        id: "invalid-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "invalid-call",
          content: invalidResult,
          _error: true,
        },
      },
    ] as never)
    const toolCall = turns[0]?.tool_calls[0]
    expect(turns).toHaveLength(1)
    expect(toolCall?.status).toBe("error")
    expect(toolCall?.arguments).toBe(JSON.stringify(argumentsValue))
    expect(toolCall?.result).toBe(invalidResult)
    expect(turns[0]?.blocks.some((block) => block.type === "tool_result")).toBe(true)
  })

  it("流式错误结果与非法历史提问都保留在同一个 assistant turn", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const invalidArguments = { questions: [{ label: "继续", description: "继续执行" }] }
    const invalidResult = JSON.stringify({
      error: "第 1 个问题缺少问题文本",
      error_code: "invalid_questions",
    })
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "invalid-stream" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "invalid-call",
          function: { name: toolName, arguments: JSON.stringify(invalidArguments) },
        },
      },
      {
        type: "tool:result:done",
        payload: {
          loop_name: "root",
          tool_call_id: "invalid-call",
          content: invalidResult,
        },
      },
    ])
    const streamed = updates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "invalid-stream",
    )
    if (!streamed || streamed.kind !== "upsert") throw new Error("missing invalid streamed turn")

    const historical = projectHistory([
      {
        id: "invalid-assistant",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "invalid-call",
              function: { name: toolName, arguments: JSON.stringify(invalidArguments) },
            },
          ],
        },
      },
      {
        id: "invalid-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "invalid-call",
          content: invalidResult,
          _error: true,
        },
      },
    ] as never)
    const streamedToolCall = streamed.turn.tool_calls[0]
    const historicalToolCall = historical[0]?.tool_calls[0]
    expect(streamedToolCall?.status).toBe("error")
    expect(streamedToolCall?.result).toBe(invalidResult)
    expect(historicalToolCall?.status).toBe("error")
    expect(historicalToolCall?.result).toBe(invalidResult)
  })
})

describe("原生智能体运行时的双通道一致性", () => {
  it("native 工具完成后仍接收同一轮的最终文本", () => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "native-answer" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          provider: "opencode",
          id: "call-write",
          function: { name: "write", arguments: '{"filePath":"a.txt"}' },
        },
      },
      {
        type: "tool:result:done",
        payload: {
          loop_name: "root",
          provider: "opencode",
          provider_item_type: "tool",
          tool_call_id: "call-write",
          content: "Wrote file successfully.",
          status: "completed",
        },
      },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", provider: "opencode", content: "已写入文件。" },
      },
      {
        type: "llm:response:done",
        payload: { loop_name: "root", provider: "opencode", status: "completed" },
      },
      {
        type: "session:post_chat_followup",
        payload: {
          assistant_entry_id: "native-answer",
          recaption: "已完成任务",
          suggestions: ["继续"],
          feedback_eligible: true,
        },
      },
    ])
    const final = updates.at(-1)

    if (!final || final.kind !== "upsert") throw new Error("missing native turn")
    expect(final.turn.status).toBe("completed")
    expect(
      final.turn.blocks.some(
        (block) => block.type === "text" && block.content === "已写入文件。",
      ),
    ).toBe(true)
    expect(final.turn.tool_calls[0]?.status).toBe("done")
    expect(final.turn.post_chat_followup).toMatchObject({
      assistant_entry_id: "native-answer",
      feedback_eligible: true,
    })
  })

  it("历史 tool_result 会把 Codex 工具从运行中还原为完成", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const turns = projectHistory([
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_codex",
              type: "function",
              function: { name: "codex.commandExecution", arguments: "{}" },
            },
          ],
        },
      },
      {
        id: "r1",
        kind: "tool_result",
        loop_name: "root",
        data: {
          tool_call_id: "call_codex",
          content: "npm install completed",
          is_error: false,
          status: "completed",
          exit_code: 0,
        },
      },
    ] as never)

    expect(turns[0]?.tool_calls[0]?.status).toBe("done")
    expect(turns[0]?.tool_calls[0]?.result).toBe("npm install completed")
  })

  it("native 工具 entry 刷新后仍与最终回答属于同一轮", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const turns = projectHistory([
      {
        id: "native-tool",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_native",
              type: "function",
              provider: "codex",
              function: { name: "codex.fileChange", arguments: "{}" },
            },
          ],
        },
      },
      {
        id: "native-result",
        kind: "tool_result",
        loop_name: "root",
        data: { tool_call_id: "call_native", content: "completed" },
      },
      {
        id: "native-answer",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "已完成",
          _first_token_ms: 210,
          _stream_duration_ms: 390,
        },
      },
      {
        id: "native-timing",
        kind: "turn_timing",
        data: {
          turn_id: "native-tool",
          first_token_delivery_ms: 180,
        },
      },
      {
        id: "native-followup",
        kind: "post_chat_followup",
        data: {
          assistant_entry_id: "native-answer",
          recaption: "已完成任务",
          suggestions: ["继续"],
          final_artifacts: [{ target: "result.md", label: "结果" }],
          feedback_eligible: true,
        },
      },
    ] as never)

    expect(turns).toHaveLength(1)
    expect(turns[0]?.id).toBe("native-answer")
    expect(turns[0]?.turn_id).toBe("native-answer")
    expect(turns[0]?.tool_calls[0]?.id).toBe("call_native")
    expect(turns[0]?.first_token_ms).toBe(210)
    expect(turns[0]?.first_token_delivery_ms).toBe(180)
    expect(turns[0]?.stream_duration_ms).toBe(390)
    expect(turns[0]?.post_chat_followup).toMatchObject({
      assistant_entry_id: "native-answer",
      recaption: "已完成任务",
      suggestions: ["继续"],
      final_artifacts: [{ target: "result.md", label: "结果" }],
      feedback_eligible: true,
    })
    expect(
      turns[0]?.blocks.some((block) => block.type === "text" && block.content === "已完成"),
    ).toBe(true)
  })

  it.each([undefined, "_interrupted", "_error"] as const)(
    "native tool-only %s 终态刷新后保留 live turn 身份",
    async (marker) => {
      const { projectHistory } = await import("../src/shared/projection/history")
      const terminalMessage: Record<string, unknown> = {
        role: "assistant",
        content: "",
      }
      if (marker) terminalMessage[marker] = true
      const turns = projectHistory([
        {
          id: "native-tool",
          kind: "message",
          loop_name: "root",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_native",
              provider: "codex",
              function: { name: "codex.fileChange", arguments: "{}" },
            }],
          },
        },
        {
          id: "native:tool-only",
          kind: "message",
          loop_name: "root",
          message: terminalMessage,
        },
      ] as never)

      expect(turns).toHaveLength(1)
      expect(turns[0]?.id).toBe("native:tool-only")
      expect(turns[0]?.turn_id).toBe("native:tool-only")
      expect(turns[0]?.tool_calls[0]?.id).toBe("call_native")
      expect(turns[0]?.status).toBe(
        marker === "_interrupted" ? "interrupted" : marker === "_error" ? "failed" : "completed",
      )
    },
  )
})

describe("真实时序的双通道等价（#2581 I1）", () => {
  it("模型请求区间在流式与历史里相同，且不用事件时间补差值", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const startedAt = "2026-01-01T00:00:00.000000+00:00"

    const liveUpdates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "timed" } },
      {
        type: "llm:content:delta",
        payload: { loop_name: "root", content: "hi", first_token_ms: 250 },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          started_at: startedAt,
          duration_ms: 1_800,
          first_token_ms: 250,
          stream_duration_ms: 1_500,
        },
      },
    ])
    const live = [...liveUpdates].reverse().find((update) => update.kind === "upsert")

    const [history] = projectHistory([
      {
        id: "timed",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "hi",
          _started_at: startedAt,
          _duration_ms: 1_800,
          _first_token_ms: 250,
          _stream_duration_ms: 1_500,
        },
      },
    ] as never)

    const liveTurn = live?.kind === "upsert" ? live.turn : null
    expect(liveTurn?.duration_ms).toBe(1_800)
    expect(liveTurn?.started_at).toBe(startedAt)
    expect(liveTurn?.first_token_ms).toBe(250)
    expect(liveTurn?.stream_duration_ms).toBe(1_500)
    expect(history.duration_ms).toBe(1_800)
    expect(history.started_at).toBe(startedAt)
    expect(history.first_token_ms).toBe(250)
    expect(history.stream_duration_ms).toBe(1_500)
  })

  it("没有生产者时序时流式与历史都不编造时长", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const liveUpdates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "untimed" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "hi" } },
      { type: "llm:response:done", payload: { loop_name: "root" } },
    ])
    const live = [...liveUpdates].reverse().find((update) => update.kind === "upsert")
    const [history] = projectHistory([
      {
        id: "untimed",
        kind: "message",
        loop_name: "root",
        message: { role: "assistant", content: "hi" },
      },
    ] as never)
    expect(live?.kind === "upsert" ? live.turn.duration_ms : undefined).toBeNull()
    expect(history.duration_ms).toBeNull()
  })

  it("工具起点与子运行区间在流式与历史里一致", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const toolStartedAt = "2026-01-01T00:00:05.000000+00:00"
    const runStartedAt = "2026-01-01T00:00:06.000000+00:00"

    const liveUpdates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "tools" } },
      {
        type: "llm:tool_call:created",
        payload: { loop_name: "root", id: "call-1", function: { name: "fork:Agent", arguments: "{}" } },
      },
      {
        type: "agent:start",
        payload: {
          loop_name: "agent:aa",
          parent_fork_tool_call_id: "call-1",
          run_id: "run-1",
          started_at: runStartedAt,
        },
      },
      {
        type: "agent:end",
        payload: {
          loop_name: "agent:aa",
          parent_fork_tool_call_id: "call-1",
          run_started_at: runStartedAt,
          run_duration_ms: 900,
          run_status: "completed",
          ok: true,
        },
      },
      {
        type: "tool:result:done",
        payload: {
          loop_name: "root",
          tool_call_id: "call-1",
          content: "done",
          duration_ms: 1_200,
          started_at: toolStartedAt,
        },
      },
    ])
    const live = liveUpdates.find(
      (update) => update.kind === "upsert" && update.turn.turn_id === "tools",
    )

    const [history] = projectHistory([
      {
        id: "tools",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call-1", function: { name: "fork:Agent", arguments: "{}" } }],
        },
      },
      {
        id: "tool-entry",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "call-1",
          content: "done",
          _duration_ms: 1_200,
          _started_at: toolStartedAt,
        },
      },
      {
        kind: "run_timing",
        loop_name: "agent:aa",
        data: {
          run_id: "run-1",
          scope: "subagent",
          anchor_entry_id: "tool-entry",
          parent_fork_tool_call_id: "call-1",
          started_at: runStartedAt,
          duration_ms: 900,
          status: "completed",
        },
      },
    ] as never)

    const liveTool = live?.kind === "upsert" ? live.turn.tool_calls[0] : null
    expect(liveTool?.started_at).toBe(toolStartedAt)
    expect(liveTool?.duration_ms).toBe(1_200)
    expect(liveTool?.subagent_runs?.[0]).toMatchObject({
      run_id: "run-1",
      started_at: runStartedAt,
      duration_ms: 900,
      status: "completed",
    })
    const historyTool = history.tool_calls[0]
    expect(historyTool.started_at).toBe(toolStartedAt)
    expect(historyTool.duration_ms).toBe(1_200)
    expect(historyTool.subagent_runs?.[0]).toMatchObject({
      run_id: "run-1",
      started_at: runStartedAt,
      duration_ms: 900,
      status: "completed",
    })
  })

  it("没有实际执行的工具不画跨度", async () => {
    const { projectHistory } = await import("../src/shared/projection/history")
    const liveUpdates = new ClientProjectionBuilder().processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "pending" } },
      {
        type: "llm:tool_call:created",
        payload: { loop_name: "root", id: "call-1", function: { name: "bash:Bash", arguments: "{}" } },
      },
    ])
    const live = [...liveUpdates].reverse().find((update) => update.kind === "upsert")
    const [history] = projectHistory([
      {
        id: "pending",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call-1", function: { name: "bash:Bash", arguments: "{}" } }],
        },
      },
    ] as never)
    expect(live?.kind === "upsert" ? live.turn.tool_calls[0].duration_ms : 0).toBeUndefined()
    expect(history.tool_calls[0].started_at).toBeUndefined()
    expect(history.tool_calls[0].duration_ms).toBeUndefined()
  })
})


describe("background task outcome parity", () => {
  it.each([
    [{ status: "completed", exit_code: 0 }, "done"],
    [{ status: "failed", exit_code: 1 }, "error"],
    [{ status: "cancelled" }, "error"],
    [{ status: "lost" }, "error"],
    [{ exit_code: 2 }, "error"],
  ])("preserves %j as %s", (task, status) => {
    const updates = new ClientProjectionBuilder().processBatch([
      { type: "bg:tasks_completed", payload: { tasks: [task] } },
    ])
    const update = updates.find((value) => value.kind === "upsert")
    expect(update?.kind === "upsert" && update.turn.blocks[0].content).toMatchObject({ status })
  })
})

it("后台唤醒来源在流式和历史中生成相同卡片，仍不作为用户导航点", async () => {
  const { projectHistory } = await import("../src/shared/projection/history")
  const { isBackgroundWakeMessage, isHiddenInternalMessage } = await import("../src/schemas/message-utils")
  const content = "<system-notification>任务已结束</system-notification>"
  const updates = new ClientProjectionBuilder().processBatch([
    { type: "user:message", payload: { entry_id: "wake", display_content: content, start_reason: "background-completion" } },
  ])
  const live = updates.flatMap((update) => update.kind === "upsert" ? [update.turn] : [])
  const history = projectHistory([
    { id: "wake", kind: "message", message: { role: "user", content, _start_reason: "background-completion" } },
  ])
  expect(live[0].blocks).toEqual(history[0].blocks)
  for (const turns of [live, history]) {
    const messages = withTurns(createInitialSessionState("session"), turns).messages
    expect(messages).toHaveLength(1)
    expect(isBackgroundWakeMessage(messages[0])).toBe(true)
    expect(isHiddenInternalMessage(messages[0])).toBe(true)
  }
  const ordinary = projectHistory([{ id: "user", kind: "message", message: { role: "user", content } }])
  expect(isBackgroundWakeMessage({ blocks: ordinary[0].blocks })).toBe(false)
})


it("普通 background 定时或协作输入保留正文，不显示后台完成卡片", async () => {
  const { projectHistory } = await import("../src/shared/projection/history")
  const { isBackgroundWakeMessage } = await import("../src/schemas/message-utils")
  const content = "每天生成销售日报"
  const updates = new ClientProjectionBuilder().processBatch([
    { type: "user:message", payload: { entry_id: "scheduled", display_content: content, start_reason: "background" } },
  ])
  const live = updates.flatMap((update) => update.kind === "upsert" ? [update.turn] : [])
  const history = projectHistory([{ id: "scheduled", kind: "message", message: { role: "user", content, _start_reason: "background" } }])
  for (const turns of [live, history]) {
    const messages = withTurns(createInitialSessionState("scheduled-session"), turns).messages
    expect(isBackgroundWakeMessage(messages[0])).toBe(false)
    expect(messages[0].content).toBe(content)
  }
})

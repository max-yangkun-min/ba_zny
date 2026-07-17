import { describe, expect, it } from "vitest"
import { ClientProjectionBuilder, projectHistory } from "../../../../src/client/shared/projection"

describe("projectHistory", () => {
  it("uses persisted display content for user messages", () => {
    const turns = projectHistory([
      {
        id: "u1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "user",
          content: "内部初始化提示词",
          _display_content: "用户输入",
        },
      },
    ])

    expect(turns[0]?.blocks).toEqual([{ type: "text", content: "用户输入" }])
  })

  it("rebuilds user, assistant, tool result, and mode turns from raw entries", () => {
    const turns = projectHistory([
      { id: "u1", kind: "message", loop_name: "root", message: { role: "user", content: "你好" } },
      {
        id: "a1",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          content: "完成",
          tool_calls: [{ id: "c1", function: { name: "Bash", arguments: "{}" } }],
        },
      },
      { id: "t1", kind: "message", loop_name: "root", message: { role: "tool", tool_call_id: "c1", content: "ok" } },
      { id: "ui1", kind: "tool_ui", loop_name: "root", data: { tool_call_id: "c1", ui: { title: "Preview" } } },
      { id: "bridge1", kind: "tool_bridge", loop_name: "root", data: { tool_call_id: "c1", bridge: { action: "open" } } },
      { id: "m1", kind: "mode_change", loop_name: "root", data: { from: "planning", to: "executing" } },
      { id: "p1", kind: "plan_status", loop_name: "root", data: { plan_yaml: "title: demo", statuses: { "1": "done" } } },
    ])

    expect(turns.map((turn) => turn.id)).toEqual(["u1", "a1", "m1", "p1"])
    expect(turns[1]?.tool_calls[0]).toMatchObject({ id: "c1", status: "done", result: "ok" })
    expect(turns[1]?.blocks.map((block) => block.type)).toEqual([
      "text",
      "tool_use",
      "tool_result",
      "tool_ui",
      "tool_bridge",
    ])
    expect(turns[2]?.blocks[0]).toMatchObject({ type: "mode_change" })
    expect(turns[3]?.blocks[0]).toMatchObject({
      type: "plan_status",
      content: { plan_yaml: "title: demo", statuses: { "1": "done" } },
    })
  })

  it("keeps failed tool results failed after reload", () => {
    const turns = projectHistory([
      {
        id: "a1",
        kind: "message",
        message: {
          role: "assistant",
          tool_calls: [{ id: "c1", function: { name: "Bash", arguments: "{}" } }],
        },
      },
      {
        id: "t1",
        kind: "message",
        message: {
          role: "tool",
          tool_call_id: "c1",
          content: '{"error":"command failed"}',
        },
      },
    ])

    expect(turns[0]?.tool_calls[0]?.status).toBe("error")
  })

  it("rebuilds compaction and tool archive turns", () => {
    const turns = projectHistory([
      {
        id: "cmp-entry",
        kind: "compaction",
        message: { role: "user", content: "<compaction-summary>summary</compaction-summary>" },
        data: {
          compaction_id: "cmp-1",
          archived_files: [{ relative_path: "archive/a.json" }],
          tokens_before: 100,
          tokens_after: 40,
        },
      },
      {
        id: "archive-entry",
        kind: "tool_result_archive",
        data: {
          compaction_id: "cmp-2",
          archived_files: [{ relative_path: "archive/b.json" }, { relative_path: "archive/c.json" }],
        },
      },
    ])

    expect(turns[0]).toMatchObject({
      kind: "compaction",
      compaction_id: "cmp-1",
      summary_full: "summary",
      archived_count: 1,
    })
    expect(turns[1]).toMatchObject({
      kind: "compaction",
      compaction_id: "cmp-2",
      summary_full: "已归档 2 个大型工具结果。",
      archived_count: 2,
    })
  })

  it("preserves and clears child ask-user pause state", () => {
    const history = [
      {
        id: "parent",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [{ id: "fork-1", function: { name: "fork:Agent", arguments: "{}" } }],
        },
      },
      {
        id: "child",
        kind: "message",
        loop_name: "agent:child",
        message: {
          role: "assistant",
          tool_calls: [{ id: "ask-1", function: { name: "AskUserQuestion", arguments: "{}" } }],
        },
      },
      {
        id: "pause",
        kind: "child_pause",
        loop_name: "root",
        data: {
          child_loop_name: "agent:child",
          child_pause_tool_call_id: "ask-1",
          parent_fork_tool_call_id: "fork-1",
          source_loop: { name: "agent:child", description: "check" },
          pause_tool_data: { name: "AskUserQuestion", arguments: { questions: [] } },
        },
      },
    ]

    const paused = projectHistory(history)
    expect(paused[0]?.tool_calls[0]).toMatchObject({ status: "awaiting_answer" })
    expect(paused[1]?.tool_calls[0]).toMatchObject({ status: "awaiting_answer" })

    const answered = projectHistory([
      ...history,
      {
        id: "answer",
        kind: "ask_user_answer",
        loop_name: "agent:child",
        data: { tool_call_id: "ask-1", answer: "A-001" },
      },
    ])
    expect(answered[0]?.tool_calls[0]).toMatchObject({ status: "done" })
    expect(answered[1]?.tool_calls[0]).toMatchObject({ status: "done" })
    expect(answered[2]?.blocks[0]).toMatchObject({
      type: "ask_user_answer",
      tool_call_id: "ask-1",
    })
  })

  it("restores an unanswered root ask-user tool from persisted messages", () => {
    const questions = [
      {
        question: "需要哪类帮助？",
        options: [{ label: "基本功能", description: "了解能力" }],
      },
    ]
    const payload = JSON.stringify({ questions })
    const turns = projectHistory([
      {
        id: "ask-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "ask-root-1",
              function: { name: "AskUserQuestion", arguments: payload },
            },
          ],
        },
      },
      {
        id: "ask-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "ask-root-1",
          content: payload,
        },
      },
    ])

    expect(turns[0]?.tool_calls[0]).toMatchObject({
      id: "ask-root-1",
      status: "awaiting_answer",
      result: payload,
    })
  })

  it("keeps an answered root ask-user tool completed", () => {
    const payload = JSON.stringify({
      questions: [
        {
          question: "需要哪类帮助？",
          options: [{ label: "基本功能", description: "了解能力" }],
        },
      ],
    })
    const turns = projectHistory([
      {
        id: "ask-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "ask-root-1",
              function: { name: "AskUserQuestion", arguments: payload },
            },
          ],
        },
      },
      {
        id: "ask-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "ask-root-1",
          content: payload,
        },
      },
      {
        id: "ask-answer",
        kind: "ask_user_answer",
        loop_name: "root",
        data: {
          tool_call_id: "ask-root-1",
          answers: { "需要哪类帮助？": "基本功能" },
        },
      },
    ])

    expect(turns[0]?.tool_calls[0]).toMatchObject({
      id: "ask-root-1",
      status: "done",
      result: null,
    })
  })

  it("does not reopen an ask-user tool after a later user message", () => {
    const payload = JSON.stringify({
      questions: [{ question: "需要哪类帮助？", options: [] }],
    })
    const turns = projectHistory([
      {
        id: "ask-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "ask-root-1",
              function: { name: "AskUserQuestion", arguments: payload },
            },
          ],
        },
      },
      {
        id: "ask-result",
        kind: "message",
        loop_name: "root",
        message: { role: "tool", tool_call_id: "ask-root-1", content: payload },
      },
      {
        id: "plain-answer",
        kind: "message",
        loop_name: "root",
        message: { role: "user", content: "改用其他方式" },
      },
    ])

    expect(turns[0]?.tool_calls[0]).toMatchObject({ status: "done" })
  })

  it("does not reopen a failed ask-user tool", () => {
    const turns = projectHistory([
      {
        id: "ask-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "ask-root-1",
              function: {
                name: "AskUserQuestion",
                arguments: JSON.stringify({ questions: "not an array" }),
              },
            },
          ],
        },
      },
      {
        id: "ask-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "ask-root-1",
          content: JSON.stringify({ error: "questions 必须是数组" }),
        },
      },
    ])

    expect(turns[0]?.tool_calls[0]).toMatchObject({
      status: "error",
      result: JSON.stringify({ error: "questions 必须是数组" }),
    })
  })

  it("restores repaired questions from a successful tool result", () => {
    const questions = [
      {
        question: '当前没有"新闻情报查询"技能，如何继续？',
        options: [
          { label: "使用其他方式", description: "改用网络搜索" },
          { label: "取消任务", description: "暂不继续" },
        ],
      },
    ]
    const resultPayload = JSON.stringify({ questions })
    const turns = projectHistory([
      {
        id: "ask-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "ask-root-1",
              function: {
                name: "AskUserQuestion",
                arguments: JSON.stringify({
                  description: "确认后续方式",
                  questions:
                    '[{"question":"当前没有"新闻情报查询"技能，如何继续？","options":[]}]',
                }),
              },
            },
          ],
        },
      },
      {
        id: "ask-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "ask-root-1",
          content: resultPayload,
        },
      },
    ])

    expect(turns[0]?.tool_calls[0]).toMatchObject({
      status: "awaiting_answer",
      result: resultPayload,
    })
  })
})

describe("ClientProjectionBuilder", () => {
  it("keeps failed ask-user status consistent between stream and history", () => {
    const argumentsJson = JSON.stringify({ questions: "not an array" })
    const resultJson = JSON.stringify({ error: "questions 必须是数组" })
    const builder = new ClientProjectionBuilder()
    const updates = builder.processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "ask-turn" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "ask-root-1",
          function: { name: "AskUserQuestion", arguments: argumentsJson },
        },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          tool_calls: [
            {
              id: "ask-root-1",
              function: { name: "AskUserQuestion", arguments: argumentsJson },
            },
          ],
        },
      },
      {
        type: "tool:result:done",
        payload: { loop_name: "root", tool_call_id: "ask-root-1", content: resultJson },
      },
    ])
    const streamedUpdate = updates[updates.length - 1]
    if (!streamedUpdate || streamedUpdate.kind !== "upsert") {
      throw new Error("missing streamed turn")
    }

    const historyTurn = projectHistory([
      {
        id: "ask-turn",
        kind: "message",
        loop_name: "root",
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "ask-root-1",
              function: { name: "AskUserQuestion", arguments: argumentsJson },
            },
          ],
        },
      },
      {
        id: "ask-result",
        kind: "message",
        loop_name: "root",
        message: {
          role: "tool",
          tool_call_id: "ask-root-1",
          content: resultJson,
        },
      },
    ])[0]

    expect(historyTurn?.tool_calls[0]?.status).toBe(
      streamedUpdate.turn.tool_calls[0]?.status,
    )
    expect(historyTurn?.tool_calls[0]?.status).toBe("error")
  })

  it("keeps a streamed root ask-user tool interactive after the pause event", () => {
    const builder = new ClientProjectionBuilder()
    const questions = [
      {
        question: "需要哪类帮助？",
        options: [{ label: "基本功能", description: "了解能力" }],
      },
    ]
    const argumentsJson = JSON.stringify({ questions })
    const updates = builder.processBatch([
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "turn-1" } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "ask-1",
          function: { name: "AskUserQuestion", arguments: "" },
        },
      },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id: "ask-1",
          function: { name: "AskUserQuestion" },
          arguments_delta: argumentsJson,
        },
      },
      {
        type: "llm:response:done",
        payload: {
          loop_name: "root",
          tool_calls: [
            { id: "ask-1", function: { name: "AskUserQuestion", arguments: argumentsJson } },
          ],
        },
      },
      {
        type: "tool:result:done",
        payload: {
          loop_name: "root",
          tool_call_id: "ask-1",
          content: argumentsJson,
        },
      },
      {
        type: "chat:end",
        payload: {
          loop_name: "root",
          status: "paused",
          pause_tool_data: {
            name: "builtin:AskUserQuestion",
            tool_call_id: "ask-1",
            arguments: { questions },
          },
        },
      },
    ])

    const finalUpdate = updates[updates.length - 1]
    expect(finalUpdate?.kind).toBe("upsert")
    if (!finalUpdate || finalUpdate.kind !== "upsert") throw new Error("missing final turn")
    expect(finalUpdate.turn.status).toBe("paused")
    expect(finalUpdate.turn.tool_calls[0]).toMatchObject({
      id: "ask-1",
      status: "awaiting_answer",
      arguments: argumentsJson,
    })
  })
})

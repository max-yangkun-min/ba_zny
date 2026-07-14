import { describe, expect, it } from "vitest"
import { projectHistory } from "../../../../src/client/shared/projection"

describe("projectHistory", () => {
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
})

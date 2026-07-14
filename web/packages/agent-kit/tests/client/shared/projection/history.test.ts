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
})

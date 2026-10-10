import { describe, expect, it } from "vitest"
import { groupWorkflowEntries } from "../../src/chat/WorkflowRunBlock"

describe("groupWorkflowEntries", () => {
  it("files output lines under the step they name, not the last announced one", () => {
    // 并行:两步先后宣告,输出后到——数文件的输出不能挂到打招呼名下
    const { groups } = groupWorkflowEntries([
      { kind: "step", stepId: "day", desc: "取日期", stepKind: "step" },
      { kind: "log", text: "  └ 输出: 2026-10-01", stepId: "day" },
      { kind: "step", stepId: "fan", desc: "并行", stepKind: "parallel" },
      { kind: "step", stepId: "files", desc: "数文件", stepKind: "step" },
      { kind: "step", stepId: "greet", desc: "打招呼", stepKind: "step", status: "done" },
      { kind: "log", text: "  └ 输出: 0", stepId: "files" },
      { kind: "log", text: "  └ 输出: 你好", stepId: "greet" },
    ])
    expect(groups.map((group) => [group.stepId, group.logs])).toEqual([
      ["day", ["  └ 输出: 2026-10-01"]],
      ["fan", []],
      ["files", ["  └ 输出: 0"]],
      ["greet", ["  └ 输出: 你好"]],
    ])
    expect(groups[3].status).toBe("done")
  })

  it("falls back to the previous step for old lines without a step id", () => {
    const { groups } = groupWorkflowEntries([
      { kind: "step", stepId: "a", desc: "A", stepKind: "step" },
      { kind: "log", text: "x" },
    ])
    expect(groups[0].logs).toEqual(["x"])
  })
})

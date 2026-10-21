import { describe, expect, it } from "vitest"
import { groupWorkflowEntries, workflowTitle } from "../../src/chat/WorkflowRunBlock"

describe("groupWorkflowEntries", () => {
  it("files output lines under the step they name, not the last announced one", () => {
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

describe("workflowTitle", () => {
  const skills = [{ skill_id: "org/weekly", display_name: "周报助手" }, { skill_id: "org/bare" }]
  it("swaps the skill id for its display name, keeping the flow suffix", () => {
    expect(workflowTitle("技能「org/weekly」 · 流程 scan", '{"skill_id":"org/weekly","flow":"scan"}', skills)).toBe(
      "技能「周报助手」 · 流程 scan",
    )
  })
  it("keeps the id when the skill has no display name or is not loaded", () => {
    expect(workflowTitle("技能「org/bare」", '{"skill_id":"org/bare"}', skills)).toBe("技能「org/bare」")
    expect(workflowTitle("技能「org/x」", '{"skill_id":"org/x"}', skills)).toBe("技能「org/x」")
    expect(workflowTitle("技能", "not json", skills)).toBe("技能")
  })
  it("inserts display names literally, without $ replacement patterns", () => {
    expect(workflowTitle("技能「org/d」", '{"skill_id":"org/d"}', [{ skill_id: "org/d", display_name: "a$$b$&" }])).toBe(
      "技能「a$$b$&」",
    )
  })
})

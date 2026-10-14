import { expect, it } from "vitest"
import { projectHistory } from "../src/shared/projection/history"

it("restores a cancelled manual compaction as interrupted", () => {
  const turns = projectHistory([{
    id: "abort-entry",
    kind: "compaction",
    loop_name: "root",
    data: {
      compaction_id: "cmp-cancelled",
      trigger: "manual",
      status: "interrupted",
      failure_reason: "user_cancel",
    },
  }])

  expect(turns).toHaveLength(1)
  expect(turns[0]).toMatchObject({
    id: "compaction:cmp-cancelled",
    status: "interrupted",
    failure_reason: "user_cancel",
  })
})

it("keeps the durable folding summary when loading history", () => {
  const [turn] = projectHistory([{
    id: "fold-1", kind: "tool_result_archive", loop_name: "root",
    data: {
      compaction_id: "fold-1", strategy: "tool_result_collapse",
      summary: "<compaction-summary>\n已折叠 4 个历史工具结果。\n</compaction-summary>",
      archived_count: 4, archived_files: [],
    },
  }])
  expect(turn.summary_full).toContain("已折叠 4 个历史工具结果")
  expect(turn.archived_count).toBe(4)
})

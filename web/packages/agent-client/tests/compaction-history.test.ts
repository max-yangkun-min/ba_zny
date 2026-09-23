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

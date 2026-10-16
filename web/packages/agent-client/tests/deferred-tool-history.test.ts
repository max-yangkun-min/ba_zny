import { expect, it } from "vitest"
import { projectHistory, type RawHistoryEntry } from "../src/shared/projection/history"

it("迟到结果更新原调用，保持一份结果块", () => {
  const entries: RawHistoryEntry[] = [
    { kind: "message", id: "a", message: { role: "assistant", content: "", tool_calls: [{ id: "slow", type: "function", function: { name: "Work", arguments: "{}" } }] } },
    { kind: "message", id: "pending", message: { role: "tool", tool_call_id: "slow", content: '{"_tool_pending":true}', _tool_pending: true } },
    { kind: "message", id: "user", message: { role: "user", content: "调整方向" } },
    { kind: "message", id: "next", message: { role: "assistant", content: "继续" } },
    { kind: "message", id: "result", message: { role: "tool", tool_call_id: "slow", content: '{"_tool_pending":true,"actual":42}' } },
  ]
  const pending = projectHistory(entries.slice(0, 2))
  expect(pending[0]?.tool_calls[0]?.status).toBe("pending")
  const complete = projectHistory(entries)
  expect(complete[0]?.tool_calls[0]).toMatchObject({ id: "slow", status: "done", result: '{"_tool_pending":true,"actual":42}' })
  expect(complete[0]?.blocks.filter(block => block.type === "tool_result")).toEqual([
    expect.objectContaining({ tool_call_id: "slow", content: '{"_tool_pending":true,"actual":42}' }),
  ])
})

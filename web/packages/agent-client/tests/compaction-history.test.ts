import { expect, it } from "vitest"
import { ClientProjectionBuilder } from "../src/shared/projection"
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

it("history alignment removes the temporary compaction cache alongside its turn", () => {
  const builder = new ClientProjectionBuilder()
  builder.processBatch([{ type: "compaction:start", payload: { compaction_id: "old", tokens_before: 5000 } }])
  builder._seedTurns([])
  const [update] = builder.processBatch([{ type: "compaction:error", payload: { compaction_id: "old", reason: "cancelled" } }])
  expect(update).toMatchObject({ kind: "upsert", turn: { status: "failed" } })
  if (update.kind === "upsert") expect(update.turn.tokens_before).toBeNull()
})

it.each(["running", "summary", "failed", "interrupted", "skipped"])("restores economic maintenance %s from one durable identity", terminal => {
  const entries: Parameters<typeof projectHistory>[0] = [{ kind: "run_start", run_id: "economic-run", economical_compaction: true, timestamp: "2026-11-12T10:00:00Z" }]
  if (terminal === "summary") entries.push({ kind: "compaction", id: "compact-economic-run", message: { role: "assistant", content: "durable summary" }, data: { compaction_id: "economic-run", trigger: "auto", summary_range: { start_entry_id: "old", end_entry_id: "old-result" } } })
  if (terminal !== "running") entries.push({ kind: "run_end", run_id: "economic-run", economical_compaction: true, status: terminal === "summary" || terminal === "skipped" ? "completed" : terminal, compaction_run: true, finish_reason: terminal })
  const turns = projectHistory(entries)
  expect(turns).toHaveLength(1)
  expect(turns[0]).toMatchObject({ turn_id: "compaction:economic-run", status: terminal === "running" ? "streaming" : terminal === "summary" || terminal === "skipped" ? "completed" : terminal })
  if (terminal === "summary") expect(turns[0]?.summary_full).toBe("durable summary")
})

it.each(["end", "error", "abort"])("status lifecycle completes durable maintenance without snapshots: %s", suffix => {
  const builder = new ClientProjectionBuilder()
  const payload = { compaction_id: "maintenance", loop_name: "root", durable: true }
  builder.processBatch([{ type: "compaction:start", payload }])
  const updates = builder.processBatch([{ type: `compaction:${suffix}`, payload: { ...payload, maintenance_terminal: true } }])
  expect(updates).toHaveLength(1)
  expect(updates[0]).toMatchObject({ kind: "upsert", turn: { turn_id: "compaction:maintenance", status: suffix === "end" ? "completed" : suffix === "error" ? "failed" : "interrupted" } })
  expect(builder.processBatch([{ type: "compaction:start", payload }])).toEqual([])
})

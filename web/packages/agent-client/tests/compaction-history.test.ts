import { expect, it } from "vitest"
import { ClientProjectionBuilder } from "../src/shared/projection"

it("history alignment removes the temporary compaction cache alongside its turn", () => {
  const builder = new ClientProjectionBuilder()
  builder.processBatch([{ type: "compaction:start", payload: { compaction_id: "old", tokens_before: 5000 } }])
  builder._seedTurns([])
  const [update] = builder.processBatch([{ type: "compaction:error", payload: { compaction_id: "old", reason: "cancelled" } }])
  expect(update).toMatchObject({ kind: "upsert", turn: { status: "failed" } })
  if (update.kind === "upsert") expect(update.turn.tokens_before).toBeNull()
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

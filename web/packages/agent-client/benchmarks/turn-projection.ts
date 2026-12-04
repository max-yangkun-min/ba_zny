import { strict as assert } from "node:assert"
import { performance } from "node:perf_hooks"
import { AgentSession } from "../src/session/agent-session"
import { withTurns } from "../src/session/state"
import type { RawEvent } from "../src/shared/projection"
import { makeTurn, textBlock } from "../tests/factories"

// From web/: pnpm --filter @agent/personal-agent exec tsx ../../web/packages/agent-client/benchmarks/turn-projection.ts
// Each sample uses a fresh session. Setup, assertions and output are outside the timed region.
const warmup = 3
const samples = 9
const rows = []

function measure<T>(run: () => T) {
  const start = performance.now()
  const result = run()
  return { result, ms: performance.now() - start }
}

function median(values: number[]) {
  return Number(values.sort((left, right) => left - right)[Math.floor(values.length / 2)].toFixed(4))
}

for (const count of [100, 1000, 5000]) {
  const turns = Array.from({ length: count }, (_, index) => makeTurn({
    turn_id: `history-${index}`,
    sequence: index + 1,
      loop_id: index > 0 && index < 10 ? `child-${index}` : "root",
    blocks: [textBlock(`Reply ${index}`)],
  }))
  const materializationState = AgentSession.fromTurns("bench", turns).getState()
  const oneMaterialization = Array.from({ length: 101 }, () =>
    measure(() => withTurns(materializationState, turns)).ms
  ).slice(10)

  for (const changed of [null, 10, 50, 200]) {
    const loaded = changed === null ? [] : turns
    const active: RawEvent[] = changed === null ? [] : turns.slice(0, Math.min(10, changed)).map((turn) => ({
      type: "loop:turn",
      payload: { turn_id: turn.turn_id, loop_name: turn.loop_id },
    }))
    const events: RawEvent[] = changed === null
      ? turns.flatMap((turn): RawEvent[] => [
          { type: "loop:turn", payload: { turn_id: turn.turn_id } },
          { type: "llm:content:delta", payload: { content: turn.blocks[0].content } },
          { type: "llm:response:done", payload: {} },
        ])
      : Array.from({ length: changed }, (_, index): RawEvent => {
          if (index < active.length) {
            return { type: "llm:content:delta", payload: { loop_name: turns[index].loop_id, content: " more" } }
          }
          if (index < count) {
            return { type: "llm:first_token:delivered", payload: {
              turn_id: turns[index].turn_id, first_token_delivery_ms: index + 1,
            } }
          }
          return { type: "loop:turn", payload: { turn_id: `new-${index}` } }
        })
    const results = Array.from({ length: warmup + samples }, () => {
      const session = AgentSession.fromTurns("bench", loaded)
      // biome-ignore lint/complexity/useLiteralKeys: TypeScript permits private access via brackets for the benchmark.
      const builder = session["projectionBuilder"]
      // Prepare active streams before measuring the frame that advances them.
      builder.processBatch(active)
      const seed = builder._seedTurns.bind(builder)
      const process = builder.processBatch.bind(builder)
      let seedMs = 0
      let processMs = 0
      let upserts = 0
      let commits = 0
      session.subscribe(() => { commits += 1 })
      builder._seedTurns = (current) => {
        seedMs += measure(() => seed(current)).ms
      }
      builder.processBatch = (pending) => {
        const { ms, result } = measure(() => process(pending))
        processMs += ms
        upserts += result.filter((update) => update.kind === "upsert").length
        return result
      }
      // biome-ignore lint/complexity/useLiteralKeys: Isolate the projection phase from socket and lifecycle processing.
      const { ms: totalMs } = measure(() => session["applyProjectionEvents"](events, changed === null))
      assert.equal(upserts, changed ?? count)
      assert.equal(session.getState().turns.length, Math.max(count, changed ?? 0))
      return { totalMs, seedMs, processMs, applyMs: totalMs - seedMs - processMs, commits }
    }).slice(warmup)
    rows.push({
      turns: count,
      case: changed === null ? "initial replay" : `live K=${changed}`,
      totalMs: median(results.map((row) => row.totalMs)),
      seedMs: median(results.map((row) => row.seedMs)),
      processMs: median(results.map((row) => row.processMs)),
      applyMs: median(results.map((row) => row.applyMs)),
      oneWithTurnsMs: median(oneMaterialization),
      commits: results[0].commits,
    })
  }
}
console.table(rows)

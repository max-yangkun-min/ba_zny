import { describe, expect, it } from "vitest"
import { LogCursor } from "../src/session/log-cursor"
import type { RawEvent } from "../src/shared/projection"

const record = (seq: number, events: RawEvent[] = [], epoch?: number): RawEvent => ({
  type: "log:record", log_seq: seq, payload: { events, epoch },
})
const delta = (step: number, seq: number): RawEvent => ({
  type: "llm:delta", step_log_seq: step, delta_seq: seq, payload: { content: "hello" },
})

describe("durable log cursor", () => {
  it("leaves legacy raw delivery and UI sequence unchanged", () => {
    const cursor = new LogCursor()
    const legacy = { type: "llm:delta", payload: { sequence: 99 } }
    expect(cursor.consume([legacy]).events).toEqual([legacy])
    expect(cursor.subscription()).toEqual({})
    cursor.consume([record(Number.NaN), record(-1), record(1.5)])
    expect(cursor.subscription()).toEqual({})
  })

  it("keeps all events of one record and deduplicates across multiple runs", () => {
    const cursor = new LogCursor()
    const first = { type: "chat:end", payload: { status: "completed", run_id: "r1" } }
    const second = { type: "task:updated", payload: {} }
    expect(cursor.consume([record(4, [first, second])]).events).toEqual([first, second])
    expect(cursor.consume([record(4, [first]), record(5), record(6, [second])]).events).toEqual([second])
    expect(cursor.subscription()).toEqual({ after_log_seq: 6 })
  })

  it("uses independent delta cursors and accepts sequence restarts after model retry", () => {
    const cursor = new LogCursor()
    expect(cursor.consume([record(20), delta(10, 1), delta(10, 1), delta(11, 1)]).events).toHaveLength(2)
    expect(cursor.consume([
      { type: "llm:stream:reset", step_log_seq: 10, payload: {} }, delta(10, 1),
    ]).events).toHaveLength(2)
    expect(cursor.subscription()).toEqual({ after_log_seq: 20 })
  })

  it("keeps all derived events of a single temporary delta", () => {
    const cursor = new LogCursor()
    const nested = [delta(4, 1), { type: "task:updated", payload: {} }]
    const group: RawEvent = { type: "log:delta", step_log_seq: 4, delta_seq: 1, payload: { events: nested } }
    expect(cursor.consume([group, group]).events).toEqual(nested)
    expect(cursor.subscription()).toEqual({})
  })

  it("retracts temporary output without resetting durable progress; epoch reloads once", () => {
    const cursor = new LogCursor()
    cursor.consume([record(9), delta(3, 1)])
    expect(cursor.consume([{ type: "log:retract", payload: {} }]).reload).toBe(true)
    expect(cursor.subscription()).toEqual({ after_log_seq: 9 })
    expect(cursor.consume([record(12, [], 2)]).reload).toBe(true)
    expect(cursor.consume([record(12, [], 2)]).reload).toBe(false)
    expect(cursor.subscription()).toEqual({ after_log_seq: 12 })
  })
  it("seeds a fresh durable boundary while retaining retract, epoch and open-step deltas", () => {
    const cursor = new LogCursor()
    cursor.seed({ afterLogSeq: 100, epoch: 2 })
    expect(cursor.subscription()).toEqual({ after_log_seq: 100 })
    cursor.seed({ afterLogSeq: 200, epoch: 2 })
    expect(cursor.subscription()).toEqual({ after_log_seq: 100 })
    expect(cursor.consume([record(100)]).events).toEqual([])
    expect(cursor.consume([delta(101, 1)]).events).toHaveLength(1)
    expect(cursor.consume([{ type: "log:retract", payload: {} }]).reload).toBe(true)
    expect(cursor.subscription()).toEqual({ after_log_seq: 100 })
    expect(cursor.consume([record(101, [], 3)]).reload).toBe(true)
    expect(cursor.subscription()).toEqual({ after_log_seq: 101 })
  })

  it("never seeds over earlier delivery or accepts an unsafe snapshot", () => {
    const cursor = new LogCursor()
    cursor.seed({ afterLogSeq: Number.MAX_SAFE_INTEGER + 1, epoch: 0 })
    expect(cursor.subscription()).toEqual({})
    cursor.consume([{ type: "log:retract", payload: {} }])
    cursor.seed({ afterLogSeq: 100, epoch: 0 })
    expect(cursor.subscription()).toEqual({})
    cursor.consume([record(5)])
    cursor.seed({ afterLogSeq: 100, epoch: 0 })
    expect(cursor.subscription()).toEqual({ after_log_seq: 5 })
  })

})

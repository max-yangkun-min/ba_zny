// @vitest-environment jsdom

import { describe, expect, it } from "vitest"
import {
  computeLayout,
  coverageUnion,
  hitRecords,
  nearestHit,
  spanIntersects,
  zoomAt,
  visibleDomain,
  DEFAULT_ZOOM,
} from "./coordinates"
import { buildWaterfallRecords, type WaterfallRecord } from "./records"
import type { TurnProjection } from "../../../schemas/projection"

function record(overrides: Partial<WaterfallRecord>): WaterfallRecord {
  return {
    id: overrides.id ?? `r-${overrides.ordinal ?? 0}`,
    lane: overrides.lane ?? "model",
    kind: overrides.kind ?? "model",
    label: overrides.label ?? "记录",
    // null 是有意义的值（起点缺失），不能用 ?? 吞掉。
    startMs: "startMs" in overrides ? (overrides.startMs ?? null) : 0,
    durationMs: "durationMs" in overrides ? (overrides.durationMs ?? null) : null,
    ordinal: overrides.ordinal ?? 0,
    turnId: overrides.turnId ?? "turn-1",
    loopId: "root",
    toolCallId: overrides.toolCallId ?? null,
    status: overrides.status ?? null,
    firstTokenMs: null,
    streamDurationMs: null,
    detail: null,
  }
}

describe("区间覆盖并集", () => {
  it("保留重叠：A=[0,100] B=[20,40] C=[150,200] 去空档后 C 从 100 开始", () => {
    // 逐条串联会把 B 算成独立一段，并集不会。
    const union = coverageUnion([
      { start: 0, end: 100 },
      { start: 20, end: 40 },
      { start: 150, end: 200 },
    ])
    expect(union).toEqual([
      { start: 0, end: 100 },
      { start: 150, end: 200 },
    ])
    const layout = computeLayout(
      [
        record({ id: "A", startMs: 0, durationMs: 100, ordinal: 0 }),
        record({ id: "B", startMs: 20, durationMs: 20, ordinal: 1 }),
        record({ id: "C", startMs: 150, durationMs: 50, ordinal: 2 }),
      ],
      "duration",
    )
    const spans = Object.fromEntries(
      layout.placed.map((item) => [item.record.id, item.span]),
    )
    expect(spans.A).toEqual({ start: 0, end: 100 })
    expect(spans.B).toEqual({ start: 20, end: 40 })
    expect(spans.C).toEqual({ start: 100, end: 150 })
    // 父子重叠不消失。
    expect(spans.B!.start).toBeGreaterThan(spans.A!.start)
    expect(spans.B!.end).toBeLessThan(spans.A!.end)
  })

  it("time 模式保留真实起点与空档，只画起点", () => {
    const layout = computeLayout(
      [
        record({ id: "A", startMs: 1000, durationMs: 500, ordinal: 0 }),
        record({ id: "C", startMs: 5000, durationMs: 100, ordinal: 1 }),
      ],
      "time",
    )
    expect(layout.domain).toEqual({ start: 1000, end: 5100 })
    for (const item of layout.placed) {
      expect(item.span?.end).toBe(item.span?.start)
    }
  })

  it("actual 模式保留实际跨度", () => {
    const layout = computeLayout(
      [record({ id: "A", startMs: 1000, durationMs: 500, ordinal: 0 })],
      "actual",
    )
    expect(layout.placed[0].span).toEqual({ start: 1000, end: 1500 })
  })

  it("零长度时间域给固定最小范围且不修改原始时长", () => {
    const layout = computeLayout(
      [record({ id: "A", startMs: 2000, durationMs: 0, ordinal: 0 })],
      "actual",
    )
    expect(layout.domain.end).toBeGreaterThan(layout.domain.start)
    expect(layout.placed[0].span).toEqual({ start: 2000, end: 2000 })
  })

  it("非法起点被排除并计数，不污染时间域", () => {
    const layout = computeLayout(
      [
        record({ id: "A", startMs: 1000, durationMs: 10, ordinal: 0 }),
        record({ id: "B", startMs: null, durationMs: 10, ordinal: 1 }),
      ],
      "actual",
    )
    expect(layout.missingStartCount).toBe(1)
    expect(layout.placed.map((item) => item.record.id)).toEqual(["A"])
    expect(layout.domain.start).toBe(1000)
  })

  it("全部缺起点时标记无时序数据，仍可切回等宽", () => {
    const records = [record({ id: "A", startMs: null, ordinal: 0 })]
    expect(computeLayout(records, "actual").hasNoTiming).toBe(true)
    const sequence = computeLayout(records, "sequence")
    expect(sequence.hasNoTiming).toBe(false)
    expect(sequence.placed[0].span).toEqual({ start: 0, end: 1 })
  })
})

describe("子行打包", () => {
  it("真实串行的工具落在同一子行，重叠的工具分行展示，长父区间不遮死内部工具", () => {
    const layout = computeLayout(
      [
        record({ id: "outer", lane: "tool", startMs: 0, durationMs: 1000, ordinal: 0 }),
        record({ id: "serial", lane: "tool", startMs: 1000, durationMs: 100, ordinal: 1 }),
        record({ id: "overlap", lane: "tool", startMs: 200, durationMs: 100, ordinal: 2 }),
      ],
      "actual",
    )
    const byId = Object.fromEntries(layout.placed.map((item) => [item.record.id, item.lane]))
    // outer 与 overlap 时间重叠 → 不同子行；serial 在 outer 结束后开始 → 回到第一行。
    expect(byId.outer).toBe(0)
    expect(byId.overlap).toBe(1)
    expect(byId.serial).toBe(0)
    expect(layout.laneCounts.tool).toBe(2)
  })
})

describe("闭区间命中", () => {
  it("端点相接算命中，起点模式只按点命中", () => {
    expect(spanIntersects({ start: 10, end: 20 }, { start: 20, end: 30 })).toBe(true)
    expect(spanIntersects({ start: 10, end: 10 }, { start: 10, end: 30 })).toBe(true)
    expect(spanIntersects({ start: 11, end: 11 }, { start: 10, end: 10 })).toBe(false)
  })

  it("只命中目标记录，空数据不产生假选择", () => {
    const layout = computeLayout(
      [
        record({ id: "A", startMs: 0, durationMs: 100, ordinal: 0 }),
        record({ id: "C", startMs: 5000, durationMs: 100, ordinal: 1 }),
      ],
      "actual",
    )
    expect(hitRecords(layout, { start: 120, end: 200 })).toEqual([])
    expect(hitRecords(layout, { start: 10, end: 20 }).map((item) => item.record.id)).toEqual([
      "A",
    ])
    expect(nearestHit(computeLayout([], "actual"), 0)).toBeNull()
    expect(nearestHit(layout, 250)?.record.id).toBe("A")
  })
})

describe("缩放与平移", () => {
  it("以指针为锚缩放，指针下的时间点保持不动", () => {
    const domain = { start: 0, end: 1000 }
    const zoomed = zoomAt(DEFAULT_ZOOM, domain, 0.5, 2)
    expect(zoomed.scale).toBe(2)
    const before = visibleDomain(DEFAULT_ZOOM, domain)
    const after = visibleDomain(zoomed, domain)
    expect(before.start + 0.5 * (before.end - before.start)).toBeCloseTo(
      after.start + 0.5 * (after.end - after.start),
    )
  })

  it("缩放不越界，恢复 1x 时回到全量域", () => {
    const domain = { start: 0, end: 1000 }
    const zoomed = zoomAt(DEFAULT_ZOOM, domain, 1, 2)
    expect(zoomed.offset).toBeLessThanOrEqual(500)
    expect(visibleDomain(zoomed, domain).end).toBeLessThanOrEqual(1000)
    expect(visibleDomain(DEFAULT_ZOOM, domain)).toEqual(domain)
  })
})

describe("记录映射", () => {
  function turn(overrides: Partial<TurnProjection>): TurnProjection {
    return {
      id: "t1",
      sequence: 1,
      turn_id: "t1",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [],
      ...overrides,
    } as TurnProjection
  }

  it("三泳道归属与稳定 ID", () => {
    const records = buildWaterfallRecords([
      turn({
        turn_id: "u1",
        role: "user",
        started_at: "2026-01-01T00:00:00.000Z",
      }),
      turn({
        turn_id: "a1",
        started_at: "2026-01-01T00:00:01.000Z",
        has_reported_timing: true,
        duration_ms: 1200,
        first_token_ms: 200,
        stream_duration_ms: 1000,
        tool_calls: [
          {
            id: "call-1",
            tool_name: "Bash",
            display_name: "执行命令",
            arguments: "",
            status: "done",
            duration_ms: 300,
            started_at: "2026-01-01T00:00:02.000Z",
            subagent_runs: [
              {
                run_id: "run-1",
                scope: "subagent",
                loop_id: "agent:aa",
                started_at: "2026-01-01T00:00:02.500Z",
                duration_ms: 900,
                status: "completed",
              },
            ],
          },
        ],
      }),
    ])
    expect(records.map((item) => item.lane)).toEqual(["input", "model", "tool", "tool"])
    expect(records[1].id).toBe("model:request:a1")
    expect(records[1].firstTokenMs).toBe(200)
    expect(records[2].id).toBe("tool:call:a1:call-1")
    expect(records[3].id).toBe("tool:subagent:a1:call-1:run-1")
    expect(records[3].startMs).toBe(Date.parse("2026-01-01T00:00:02.500Z"))
  })

  it("缺少有效拆分时不分段；无效 ISO 当缺失", () => {
    const records = buildWaterfallRecords([
      turn({
        turn_id: "a1",
        duration_ms: 100,
        first_token_ms: 10,
        started_at: "bad-date",
        has_reported_timing: true,
      }),
      turn({ turn_id: "a2", duration_ms: 100, first_token_ms: 10 }),
    ])
    expect(records[0].firstTokenMs).toBeNull()
    expect(records[0].startMs).toBeNull()
    // 只有 first_token 没有 stream_duration 也不算可用拆分样本。
    expect(records[1].firstTokenMs).toBeNull()
  })

  it("旧会话的落盘时刻不算真实起点，时间模式按未知处理", () => {
    const records = buildWaterfallRecords([
      // 有 started_at 但没有生产者标记 → 起点未知，不画到时间轴上。
      turn({ turn_id: "legacy", started_at: "2026-01-01T00:00:03.000Z" }),
      turn({
        turn_id: "real",
        started_at: "2026-01-01T00:00:01.000Z",
        has_reported_timing: true,
      }),
    ])
    expect(records[0].startMs).toBeNull()
    expect(records[1].startMs).toBe(Date.parse("2026-01-01T00:00:01.000Z"))
    const layout = computeLayout(records, "actual")
    expect(layout.missingStartCount).toBe(1)
    expect(layout.placed.map((item) => item.record.turnId)).toEqual(["real"])
  })
})

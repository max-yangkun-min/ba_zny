/**
 * 四模式坐标与区间运算。
 *
 * 纯函数，不依赖 React 与时间来源；所有输入都来自 `records.ts` 已经校验过的
 * 值。语义见 #2581 B1。
 */

import type { WaterfallLane, WaterfallRecord } from "./records"

export type WaterfallMode = "sequence" | "duration" | "time" | "actual"

export const WATERFALL_MODES: { id: WaterfallMode; label: string; hint: string }[] = [
  { id: "sequence", label: "等宽序列", hint: "按展示顺序等宽排列，与时间无关" },
  { id: "duration", label: "耗时去空档", hint: "移除记录之间的空档，保留条宽与重叠" },
  { id: "time", label: "时间起点", hint: "保留真实起点与空档，只画起点" },
  { id: "actual", label: "真实时间轴", hint: "保留真实起点、空档与实际跨度" },
]

export interface Span {
  start: number
  end: number
}

export interface PlacedRecord {
  record: WaterfallRecord
  span: Span | null
  /** 该记录落在哪个子行，避免长父区间遮死内部工具。 */
  lane: number
  laneCount: number
}

export interface WaterfallLayout {
  mode: WaterfallMode
  placed: PlacedRecord[]
  domain: Span
  /** 时间模式中被排除、无法定位的记录数。 */
  missingStartCount: number
  /** 全部记录都无法定位时为 true，UI 显示"无时序数据"。 */
  hasNoTiming: boolean
  laneCounts: Record<WaterfallLane, number>
}

/** 时间域长度为 0 时给一个固定最小可见范围，但不修改任何原始时长。 */
const MIN_DOMAIN_MS = 1

interface Interval {
  record: WaterfallRecord
  span: Span
}

function intervalsFor(records: WaterfallRecord[]): Interval[] {
  const intervals: Interval[] = []
  for (const record of records) {
    if (record.startMs === null) continue
    const end = record.startMs + (record.durationMs ?? 0)
    intervals.push({ record, span: { start: record.startMs, end: Math.max(end, record.startMs) } })
  }
  return intervals
}

/**
 * 全体区间覆盖并集。去空档必须基于并集，不能逐条串联，否则 A=[0,100]、
 * B=[20,40]、C=[150,200] 会把重叠算成两段。
 */
export function coverageUnion(intervals: { start: number; end: number }[]): Span[] {
  const sorted = [...intervals]
    .filter((item) => Number.isFinite(item.start) && Number.isFinite(item.end))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const union: Span[] = []
  for (const item of sorted) {
    const last = union[union.length - 1]
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end)
      continue
    }
    union.push({ start: item.start, end: item.end })
  }
  return union
}

/** 把真实时间映射到去掉空档后的压缩时间。位于空档里的点映射到前一段末尾。 */
export function compactTime(union: Span[], value: number): number {
  let offset = 0
  for (const span of union) {
    if (value < span.start) return offset
    if (value <= span.end) return offset + (value - span.start)
    offset += span.end - span.start
  }
  return offset
}

function assignLanes(placed: { record: WaterfallRecord; span: Span | null }[]): {
  rows: PlacedRecord[]
  laneCounts: Record<WaterfallLane, number>
} {
  const laneEnds: Record<WaterfallLane, number[]> = { input: [], model: [], tool: [] }
  const rows = placed.map((item) => {
    const ends = laneEnds[item.record.lane]
    // 零宽或缺失跨度的记录固定放第一行，避免它把整条泳道推高。
    let lane = 0
    if (item.span && item.span.end > item.span.start) {
      lane = ends.findIndex((end) => end <= item.span!.start)
      if (lane < 0) lane = ends.length
      ends[lane] = item.span.end
    }
    return { record: item.record, span: item.span, lane, laneCount: 1 }
  })
  const laneCounts = {
    input: Math.max(laneEnds.input.length, 1),
    model: Math.max(laneEnds.model.length, 1),
    tool: Math.max(laneEnds.tool.length, 1),
  }
  for (const row of rows) {
    row.laneCount = Math.max(laneCounts[row.record.lane], row.lane + 1)
  }
  return { rows, laneCounts }
}

export function computeLayout(
  records: WaterfallRecord[],
  mode: WaterfallMode,
): WaterfallLayout {
  const missingStartCount = records.filter((record) => record.startMs === null).length
  const timed = intervalsFor(records)

  if (mode === "sequence") {
    const placed = records.map((record) => ({
      record,
      span: { start: record.ordinal, end: record.ordinal + 1 } as Span,
    }))
    const { rows, laneCounts } = assignLanes(placed)
    return {
      mode,
      placed: rows,
      domain: { start: 0, end: Math.max(placed.length, MIN_DOMAIN_MS) },
      missingStartCount,
      hasNoTiming: false,
      laneCounts,
    }
  }

  if (timed.length === 0) {
    return {
      mode,
      placed: [],
      domain: { start: 0, end: MIN_DOMAIN_MS },
      missingStartCount,
      hasNoTiming: true,
      laneCounts: { input: 1, model: 1, tool: 1 },
    }
  }

  if (mode === "duration") {
    const union = coverageUnion(timed.map((item) => item.span))
    const total = union.reduce((sum, span) => sum + (span.end - span.start), 0)
    const placed = timed.map((item) => ({
      record: item.record,
      span: {
        start: compactTime(union, item.span.start),
        end: compactTime(union, item.span.end),
      },
    }))
    const { rows, laneCounts } = assignLanes(placed)
    return {
      mode,
      placed: rows,
      domain: { start: 0, end: Math.max(total, MIN_DOMAIN_MS) },
      missingStartCount,
      hasNoTiming: false,
      laneCounts,
    }
  }

  const minStart = Math.min(...timed.map((item) => item.span.start))
  const maxEnd = Math.max(...timed.map((item) => item.span.end))
  const placed = timed.map((item) => ({
    record: item.record,
    span:
      mode === "time"
        ? { start: item.span.start, end: item.span.start }
        : item.span,
  }))
  const { rows, laneCounts } = assignLanes(placed)
  return {
    mode,
    placed: rows,
    domain: { start: minStart, end: Math.max(maxEnd, minStart + MIN_DOMAIN_MS) },
    missingStartCount,
    hasNoTiming: false,
    laneCounts,
  }
}

/** 闭区间相交：端点相接算命中；起点模式的零宽区间只按点命中。 */
export function spanIntersects(span: Span, range: Span): boolean {
  if (span.start === span.end) {
    return span.start >= range.start && span.start <= range.end
  }
  return span.start <= range.end && span.end >= range.start
}

export function hitRecords(
  layout: WaterfallLayout,
  range: Span | null,
): PlacedRecord[] {
  if (!range) return []
  const start = Math.min(range.start, range.end)
  const end = Math.max(range.start, range.end)
  return layout.placed.filter(
    (item) => item.span !== null && spanIntersects(item.span, { start, end }),
  )
}

/**
 * 点击空白：取距离最近且命中的记录，返回它最小的命中区间。
 * 空数据不产生假选择。
 */
export function nearestHit(
  layout: WaterfallLayout,
  point: number,
): { record: WaterfallRecord; span: Span } | null {
  let best: { record: WaterfallRecord; span: Span; distance: number } | null = null
  for (const item of layout.placed) {
    if (!item.span) continue
    const span = item.span
    const distance =
      point < span.start ? span.start - point : point > span.end ? point - span.end : 0
    if (best !== null && distance >= best.distance) continue
    best = { record: item.record, span, distance }
  }
  if (!best) return null
  return { record: best.record, span: best.span }
}

export interface ZoomState {
  /** 1 表示全量可见；大于 1 表示放大。 */
  scale: number
  /** 视口左端在域内的偏移（毫秒）。 */
  offset: number
}

export const DEFAULT_ZOOM: ZoomState = { scale: 1, offset: 0 }

/** 以指针为锚缩放：指针下的时间点在缩放前后保持不动。 */
export function zoomAt(
  zoom: ZoomState,
  domain: Span,
  pointerRatio: number,
  factor: number,
): ZoomState {
  const width = domain.end - domain.start
  const maxScale = 64
  const scale = Math.min(maxScale, Math.max(1, zoom.scale * factor))
  const anchor = zoom.offset + pointerRatio * (width / zoom.scale)
  const offset = Math.max(
    0,
    Math.min(width - width / scale, anchor - pointerRatio * (width / scale)),
  )
  return { scale, offset }
}

export function visibleDomain(zoom: ZoomState, domain: Span): Span {
  const width = domain.end - domain.start
  const visible = width / zoom.scale
  const offset = Math.max(0, Math.min(width - visible, zoom.offset))
  return { start: domain.start + offset, end: domain.start + offset + visible }
}

export function panBy(zoom: ZoomState, domain: Span, deltaMs: number): ZoomState {
  const width = domain.end - domain.start
  const visible = width / zoom.scale
  return {
    scale: zoom.scale,
    offset: Math.max(0, Math.min(width - visible, zoom.offset + deltaMs)),
  }
}

/** 域坐标 → 0..1 比例。 */
export function toRatio(value: number, domain: Span): number {
  const width = domain.end - domain.start
  if (width <= 0) return 0
  return (value - domain.start) / width
}

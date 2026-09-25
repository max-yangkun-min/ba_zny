/**
 * 开发者耗时瀑布：三泳道概览 + 四模式坐标 + 区间筛选。
 *
 * 概览固定在记录滚动区顶部；控件高度与轨道分开，小屏换行。
 * 交互语义见 #2581 B1/B2。
 */

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@blade-hq/ui/composites/tooltip"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react"
import type { TurnProjection } from "../../../schemas/projection"
import {
  computeLayout,
  DEFAULT_ZOOM,
  hitRecords,
  nearestHit,
  panBy,
  toRatio,
  visibleDomain,
  zoomAt,
  WATERFALL_MODES,
  type PlacedRecord,
  type Span,
  type WaterfallMode,
  type ZoomState,
} from "./coordinates"
import { buildWaterfallRecords, type WaterfallLane, type WaterfallRecord } from "./records"

const MODE_STORAGE_KEY = "blade.developer.waterfall.mode"
/** 概览轨道约 50px 高，小屏换行；泳道多行时按需增高。 */
const TRACK_HEIGHT_PX = 50
const ROW_HEIGHT_PX = 8
const DRAG_THRESHOLD_PX = 3
const TOOLTIP_DELAY_MS = 120

const LANE_LABELS: Record<WaterfallLane, string> = {
  input: "输入",
  model: "模型",
  tool: "工具",
}

const KIND_TONE: Record<string, string> = {
  user: "bg-slate-400",
  context: "bg-slate-300",
  notification: "bg-slate-300",
  model: "bg-sky-500",
  compaction: "bg-teal-500",
  tool: "bg-violet-500",
  subagent: "bg-violet-400",
}

function readStoredMode(): WaterfallMode {
  // 不可用存储时仍能使用：任何异常都回落到默认等宽序列。
  try {
    const raw = window.localStorage.getItem(MODE_STORAGE_KEY)
    if (raw && WATERFALL_MODES.some((mode) => mode.id === raw)) {
      return raw as WaterfallMode
    }
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return "sequence"
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`
}

function formatClock(value: number | null): string {
  if (value === null) return "未知"
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}

interface TooltipState {
  record: WaterfallRecord
  /** 落点上重叠的全部记录，供逐条选择。 */
  stack: WaterfallRecord[]
  xRatio: number
}

export interface LatencyWaterfallProps {
  sessionId: string
  turns: TurnProjection[]
  selectedRecordId: string | null
  onSelectRecord: (record: WaterfallRecord | null) => void
  /**
   * 区间筛选结果；null 表示未筛选。必须是稳定引用（useCallback），
   * 否则每次渲染都会重放"切会话/切模式清空"逻辑。
   */
  onFilterChange: (records: WaterfallRecord[] | null, range: Span | null) => void
  /** 点击记录时定位到右侧记录表。 */
  onLocateRecord?: (record: WaterfallRecord) => void
}

export function LatencyWaterfall({
  sessionId,
  turns,
  selectedRecordId,
  onSelectRecord,
  onFilterChange,
  onLocateRecord,
}: LatencyWaterfallProps) {
  const [mode, setMode] = useState<WaterfallMode>(readStoredMode)
  const [zoom, setZoom] = useState<ZoomState>(DEFAULT_ZOOM)
  const [selection, setSelection] = useState<Span | null>(null)
  const [draftSelection, setDraftSelection] = useState<Span | null>(null)
  const [tooltip, setTooltip] = useState<TooltipState | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startRatio: number
    startClientX: number
    active: boolean
  } | null>(null)
  const panRef = useRef<{ pointerId: number; startX: number; startOffset: number } | null>(
    null,
  )
  const tooltipTimerRef = useRef<number | null>(null)

  const records = useMemo(() => buildWaterfallRecords(turns), [turns])
  const layout = useMemo(() => computeLayout(records, mode), [records, mode])
  const domain = useMemo(() => visibleDomain(zoom, layout.domain), [zoom, layout.domain])

  const clearTooltipTimer = useCallback(() => {
    if (tooltipTimerRef.current !== null) {
      window.clearTimeout(tooltipTimerRef.current)
      tooltipTimerRef.current = null
    }
  }, [])

  // 卸载时清除悬停定时器，避免在已卸载组件上 setState。
  useEffect(() => clearTooltipTimer, [clearTooltipTimer])

  // 切换会话清空选中与筛选；模式与缩放保留在组件生命周期内。
  const activeSessionRef = useRef(sessionId)
  useEffect(() => {
    if (activeSessionRef.current === sessionId) return
    activeSessionRef.current = sessionId
    setSelection(null)
    setDraftSelection(null)
    setTooltip(null)
    setZoom(DEFAULT_ZOOM)
    onFilterChange(null, null)
  }, [sessionId, onFilterChange])

  const clearSelection = useCallback(() => {
    setSelection(null)
    setDraftSelection(null)
    onFilterChange(null, null)
  }, [onFilterChange])

  const commitSelection = useCallback(
    (range: Span | null) => {
      setSelection(range)
      onFilterChange(range ? hitRecords(layout, range).map((item) => item.record) : null, range)
    },
    [layout, onFilterChange],
  )

  const switchMode = useCallback(
    (next: WaterfallMode) => {
      if (next === mode) return
      setMode(next)
      // 模式切换清除选区和缩放，保留记录选中 ID。
      setZoom(DEFAULT_ZOOM)
      setDraftSelection(null)
      try {
        window.localStorage.setItem(MODE_STORAGE_KEY, next)
      } catch {
        /* 存储不可用时仍然切换 */
      }
      commitSelection(null)
    },
    [commitSelection, mode],
  )

  // prepend 更早数据：真实时间/序列模式保持选区，压缩模式坐标重排则清除。
  const previousRecordsRef = useRef(records)
  useEffect(() => {
    const previous = previousRecordsRef.current
    previousRecordsRef.current = records
    if (!selection) return
    if (mode === "duration") {
      commitSelection(null)
      return
    }
    const grew = records.length > previous.length
    if (grew && mode === "sequence") {
      // 序列模式下 prepend 会让所有既有 ordinal 平移，旧数值会悄悄过滤成另一段。
      commitSelection(null)
    }
  }, [commitSelection, mode, records, selection])

  // 滚轮缩放：只在控件实际消费时阻止页面滚动。React 的 onWheel 在部分浏览器
  // 里是 passive 的，必须手动注册 non-passive 监听。
  useEffect(() => {
    const element = trackRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (!event.deltaY) return
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const ratio =
        rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0.5
      setZoom((current) => zoomAt(current, layout.domain, ratio, event.deltaY < 0 ? 1.2 : 1 / 1.2))
    }
    element.addEventListener("wheel", onWheel, { passive: false })
    return () => element.removeEventListener("wheel", onWheel)
  }, [layout.domain])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (!selection && !draftSelection) return
      clearSelection()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [clearSelection, draftSelection, selection])

  const ratioToValue = useCallback(
    (clientX: number): number => {
      const element = trackRef.current
      if (!element) return domain.start
      const rect = element.getBoundingClientRect()
      const ratio = rect.width > 0 ? (clientX - rect.left) / rect.width : 0
      return domain.start + Math.min(1, Math.max(0, ratio)) * (domain.end - domain.start)
    },
    [domain],
  )

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button === 2) {
        // 放大后右键拖动平移。
        if (zoom.scale <= 1) return
        panRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startOffset: zoom.offset,
        }
        return
      }
      if (event.button !== 0) return
      const ratio = toRatio(ratioToValue(event.clientX), domain)
      dragRef.current = {
        pointerId: event.pointerId,
        startRatio: ratio,
        startClientX: event.clientX,
        active: false,
      }
    },
    [domain, ratioToValue, zoom.offset, zoom.scale],
  )

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const pan = panRef.current
      if (pan && pan.pointerId === event.pointerId) {
        const element = trackRef.current
        const rect = element?.getBoundingClientRect()
        if (!rect || rect.width <= 0) return
        const deltaMs = ((pan.startX - event.clientX) / rect.width) * (layout.domain.end - layout.domain.start)
        setZoom((current) => panBy({ ...current, offset: pan.startOffset }, layout.domain, deltaMs))
        return
      }
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      const ratio = toRatio(ratioToValue(event.clientX), domain)
      // 阈值是屏幕像素，不是域单位：域在等宽序列模式下只有个位数、在真实时间
      // 模式下是上万毫秒，用域单位判会让同一个拖拽在不同模式下一会儿生效一会儿
      // 不生效。
      if (!drag.active && Math.abs(event.clientX - drag.startClientX) < DRAG_THRESHOLD_PX) {
        return
      }
      drag.active = true
      setDraftSelection({
        start: drag.startRatio * (domain.end - domain.start) + domain.start,
        end: ratio * (domain.end - domain.start) + domain.start,
      })
      // 拖到边缘时自动平移，让选区能继续延伸。
      const element = trackRef.current
      const rect = element?.getBoundingClientRect()
      if (rect && rect.width > 0) {
        const edge = 12
        if (event.clientX - rect.left < edge) {
          setZoom((current) => panBy(current, layout.domain, -(layout.domain.end - layout.domain.start) / current.scale / 8))
        } else if (rect.right - event.clientX < edge) {
          setZoom((current) => panBy(current, layout.domain, (layout.domain.end - layout.domain.start) / current.scale / 8))
        }
      }
    },
    [domain, layout.domain, ratioToValue],
  )

  const endDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const pan = panRef.current
      if (pan && pan.pointerId === event.pointerId) {
        panRef.current = null
        return
      }
      const drag = dragRef.current
      dragRef.current = null
      if (cancelled) {
        setDraftSelection(null)
        return
      }
      if (!drag?.active) {
        setDraftSelection(null)
        return
      }
      const ratio = toRatio(ratioToValue(event.clientX), domain)
      const start = drag.startRatio * (domain.end - domain.start) + domain.start
      const end = ratio * (domain.end - domain.start) + domain.start
      setDraftSelection(null)
      if (Math.abs(end - start) < 1) {
        commitSelection(null)
        return
      }
      commitSelection({ start, end })
    },
    [commitSelection, domain, ratioToValue],
  )

  const onRecordClick = useCallback(
    (placed: PlacedRecord) => {
      // 点击记录时先清除会隐藏该目标的区间过滤。
      const range = selection
      if (range && placed.span && !(placed.span.start <= Math.max(range.start, range.end) && placed.span.end >= Math.min(range.start, range.end))) {
        clearSelection()
      }
      onSelectRecord(placed.record)
      onLocateRecord?.(placed.record)
    },
    [clearSelection, onLocateRecord, onSelectRecord, selection],
  )

  const onTrackClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const hit = nearestHit(layout, ratioToValue(event.clientX))
      if (!hit) {
        // 空数据不产生假选择。
        return
      }
      onSelectRecord(hit.record)
      onLocateRecord?.(hit.record)
    },
    [layout, onLocateRecord, onSelectRecord, ratioToValue],
  )

  // 空白处点击的键盘等价操作：聚焦在轨道内任一记录条时也能定位最近记录。
  const onTrackKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "Enter" && event.key !== " ") return
      const rect = trackRef.current?.getBoundingClientRect()
      if (!rect) return
      event.preventDefault()
      const hit = nearestHit(layout, domain.start)
      if (!hit) return
      onSelectRecord(hit.record)
      onLocateRecord?.(hit.record)
    },
    [domain.start, layout, onLocateRecord, onSelectRecord],
  )

  const showTooltip = useCallback(
    (record: WaterfallRecord, stack: WaterfallRecord[], xRatio: number) => {
      clearTooltipTimer()
      tooltipTimerRef.current = window.setTimeout(() => {
        setTooltip({ record, stack, xRatio })
      }, TOOLTIP_DELAY_MS)
    },
    [clearTooltipTimer],
  )

  const activeSelection = draftSelection ?? selection
  const tooltipRecord = tooltip?.record ?? null
  const geometry = laneGeometry(layout.laneCounts)
  const recordsAt = useCallback(
    (placed: PlacedRecord): WaterfallRecord[] => {
      if (!placed.span) return [placed.record]
      const span = placed.span
      // 同泳道内与该记录区间相交的全部记录，供 tooltip 逐条选择。
      return layout.placed
        .filter(
          (item) =>
            item.record.lane === placed.record.lane &&
            item.span !== null &&
            item.span.start <= span.end &&
            item.span.end >= span.start,
        )
        .map((item) => item.record)
    },
    [layout.placed],
  )

  if (layout.hasNoTiming) {
    return (
      <section
        aria-label="耗时瀑布"
        className="mb-5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)] p-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xs font-semibold text-[hsl(var(--foreground))]">耗时瀑布</h2>
          <ModeSwitcher mode={mode} onSwitch={switchMode} />
        </div>
        <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
          无时序数据（{layout.missingStartCount} 条记录缺少起点）。可切回等宽序列浏览。
        </p>
      </section>
    )
  }

  return (
    <section
      aria-label="耗时瀑布"
      className="mb-5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-[hsl(var(--foreground))]">耗时瀑布</h2>
        <div className="flex flex-wrap items-center gap-2">
          <ModeSwitcher mode={mode} onSwitch={switchMode} />
          <button
            type="button"
            onClick={() =>
              setZoom((current) => zoomAt(current, layout.domain, 0.5, 1.2))
            }
            disabled={zoom.scale >= 64}
            aria-label="放大时间轴"
            className="rounded border border-[hsl(var(--border))] px-1.5 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))] disabled:opacity-40"
          >
            放大
          </button>
          <button
            type="button"
            onClick={() =>
              setZoom((current) => zoomAt(current, layout.domain, 0.5, 1 / 1.2))
            }
            disabled={zoom.scale <= 1}
            aria-label="缩小时间轴"
            className="rounded border border-[hsl(var(--border))] px-1.5 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))] disabled:opacity-40"
          >
            缩小
          </button>
          <button
            type="button"
            onClick={clearSelection}
            disabled={!activeSelection && zoom.scale === 1}
            className="rounded border border-[hsl(var(--border))] px-1.5 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))] disabled:opacity-40"
          >
            清除缩放与选区
          </button>
        </div>
      </div>
      {layout.missingStartCount > 0 ? (
        <p className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
          {layout.missingStartCount} 条记录缺少起点，未参与时间模式。
        </p>
      ) : null}
      {/* 概览轨道：指针缩放/拖选。键盘用户通过下方记录条与缩放按钮完成同样操作。 */}
      <div
        ref={trackRef}
        aria-label="耗时瀑布概览"
        className="relative mt-2 select-none rounded-sm bg-[hsl(var(--border)/0.3)]"
        style={{ height: `${geometry.height}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => endDrag(event, false)}
        onPointerCancel={(event) => endDrag(event, true)}
        onClick={onTrackClick}
        onKeyDown={onTrackKeyDown}
        onContextMenu={(event) => {
          event.preventDefault()
          clearSelection()
        }}
        onDoubleClick={clearSelection}
        onMouseLeave={() => {
          clearTooltipTimer()
          setTooltip(null)
        }}
      >
        {(["input", "model", "tool"] as WaterfallLane[]).map((lane) => (
          <div
            key={lane}
            className="absolute left-0 right-0"
            style={{
              top: `${geometry.tops[lane]}px`,
              height: `${ROW_HEIGHT_PX * (layout.laneCounts[lane] ?? 1)}px`,
            }}
            aria-label={`${LANE_LABELS[lane]}行`}
          >
            {layout.placed
              .filter((placed) => placed.record.lane === lane && placed.span)
              .map((placed) => (
                <RecordBar
                  key={placed.record.id}
                  placed={placed}
                  lane={lane}
                  domain={domain}
                  selected={placed.record.id === selectedRecordId}
                  onSelect={onRecordClick}
                  onHover={() =>
                    showTooltip(
                      placed.record,
                      recordsAt(placed),
                      toRatio(placed.span ? placed.span.start : 0, domain),
                    )
                  }
                  onHoverEnd={() => {
                    clearTooltipTimer()
                    setTooltip(null)
                  }}
                />
              ))}
          </div>
        ))}
        {activeSelection ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 border border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.12)]"
            style={{
              left: `${toRatio(Math.min(activeSelection.start, activeSelection.end), domain) * 100}%`,
              width: `${
                Math.abs(
                  toRatio(activeSelection.end, domain) - toRatio(activeSelection.start, domain),
                ) * 100
              }%`,
            }}
          />
        ) : null}
        <HoverTooltip
          tooltip={tooltipRecord ? tooltip : null}
          onClose={() => {
            clearTooltipTimer()
            setTooltip(null)
          }}
        />
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[hsl(var(--muted-foreground))]">
        {(["input", "model", "tool"] as WaterfallLane[]).map((lane) => (
          <span key={lane} className="flex items-center gap-1">
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-sm ${KIND_TONE[lane === "input" ? "context" : lane]}`}
            />
            {LANE_LABELS[lane]}
          </span>
        ))}
        <span>
          {WATERFALL_MODES.find((item) => item.id === mode)?.hint}
        </span>
        {zoom.scale > 1 ? <span>缩放 {zoom.scale.toFixed(1)}×</span> : null}
      </div>
    </section>
  )
}

/** 泳道纵向位置与整体高度：按实际行数堆叠，空档由空泳道占位。 */
function laneGeometry(laneCounts: Record<WaterfallLane, number>): {
  tops: Record<WaterfallLane, number>
  height: number
} {
  const inputRows = laneCounts.input
  const modelRows = laneCounts.model
  const tops = {
    input: 1,
    model: 1 + inputRows * ROW_HEIGHT_PX,
    tool: 1 + (inputRows + modelRows) * ROW_HEIGHT_PX,
  }
  const total = 2 + (inputRows + modelRows + laneCounts.tool) * ROW_HEIGHT_PX
  return { tops, height: Math.max(TRACK_HEIGHT_PX, total) }
}

function ModeSwitcher({
  mode,
  onSwitch,
}: {
  mode: WaterfallMode
  onSwitch: (mode: WaterfallMode) => void
}) {
  return (
    <fieldset className="flex flex-wrap gap-1 border-0 p-0">
      <legend className="sr-only">瀑布模式</legend>
      {WATERFALL_MODES.map((item) => (
        <button
          key={item.id}
          type="button"
          aria-pressed={mode === item.id}
          title={item.hint}
          onClick={() => onSwitch(item.id)}
          className={`rounded px-1.5 py-0.5 text-[11px] ${
            mode === item.id
              ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
              : "border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))]"
          }`}
        >
          {item.label}
        </button>
      ))}
    </fieldset>
  )
}

function RecordBar({
  placed,
  lane,
  domain,
  selected,
  onSelect,
  onHover,
  onHoverEnd,
}: {
  placed: PlacedRecord
  lane: WaterfallLane
  domain: Span
  selected: boolean
  onSelect: (placed: PlacedRecord) => void
  onHover: () => void
  onHoverEnd: () => void
}) {
  const record = placed.record
  const span = placed.span
  if (!span) return null
  const left = toRatio(span.start, domain)
  const right = toRatio(span.end, domain)
  const width = Math.max(right - left, 0.004)
  const failed =
    record.status === "failed" ||
    record.status === "error" ||
    record.status === "interrupted"
  const cancelled = record.status === "cancelled"
  const waiting =
    record.firstTokenMs !== null && record.startMs !== null ? record.firstTokenMs : null
  const decode =
    record.streamDurationMs !== null && record.durationMs !== null && waiting !== null
      ? Math.max(0, record.durationMs - waiting)
      : null
  return (
    <button
      type="button"
      aria-label={`${record.label}${record.durationMs === null ? "" : `，${formatDuration(record.durationMs)}`}`}
      aria-pressed={selected}
      data-waterfall-record-id={record.id}
      onClick={(event) => {
        event.stopPropagation()
        onSelect(placed)
      }}
      onMouseEnter={onHover}
      onMouseLeave={onHoverEnd}
      onFocus={onHover}
      onBlur={onHoverEnd}
      className={`absolute overflow-hidden rounded-sm ${
        failed
          ? "bg-rose-500"
          : cancelled
            ? "bg-amber-500"
            : (KIND_TONE[record.kind] ?? KIND_TONE[lane])
      } ${selected ? "ring-2 ring-[hsl(var(--primary))]" : ""}`}
      style={{
        left: `${left * 100}%`,
        width: `${width * 100}%`,
        top: `${placed.lane * ROW_HEIGHT_PX}px`,
        height: `${ROW_HEIGHT_PX}px`,
        minWidth: "3px",
      }}
    >
      {waiting !== null && decode !== null && record.durationMs ? (
        <>
          {/* 浅色段=首 token 前等待，深色段=最终解码。 */}
          <span
            aria-hidden="true"
            className="absolute inset-y-0 left-0 bg-sky-300"
            style={{ width: `${(waiting / record.durationMs) * 100}%` }}
          />
          <span
            aria-hidden="true"
            className="absolute inset-y-0 right-0 bg-sky-600"
            style={{ width: `${(decode / record.durationMs) * 100}%` }}
          />
        </>
      ) : null}
    </button>
  )
}

/**
 * 悬停提示：锚点是轨道底边上、落在记录起点处的一个不可见点，提示内容挂到弹层根；
 * 打开时机仍由轨道的悬停逻辑决定（受控）。
 */
function HoverTooltip({ tooltip, onClose }: { tooltip: TooltipState | null; onClose: () => void }) {
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip open={tooltip !== null} onOpenChange={(open) => !open && onClose()}>
        <TooltipTrigger asChild>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-full h-0 w-0"
            style={{ left: `${(tooltip?.xRatio ?? 0) * 100}%` }}
          />
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          sideOffset={4}
          className="pointer-events-none flex-col items-start gap-0 text-[11px] leading-4"
        >
          {tooltip ? <HoverTooltipBody tooltip={tooltip} /> : null}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function HoverTooltipBody({ tooltip }: { tooltip: TooltipState }) {
  const { record, stack } = tooltip
  // tooltip 始终显示原始时刻与耗时，不显示压缩坐标。
  const startMs = record.startMs
  const endMs = startMs !== null && record.durationMs !== null ? startMs + record.durationMs : null
  return (
    <>
      <p className="font-medium">{record.label}</p>
      <p>状态：{record.status ?? "未知"}</p>
      <p>起点：{formatClock(startMs)}</p>
      <p>结束：{formatClock(endMs)}</p>
      <p>总耗时：{record.durationMs === null ? "未知" : formatDuration(record.durationMs)}</p>
      {record.firstTokenMs !== null && record.streamDurationMs !== null ? (
        <>
          <p>首 token：{formatDuration(record.firstTokenMs)}</p>
          <p>解码：{formatDuration(record.streamDurationMs)}</p>
        </>
      ) : record.kind === "model" ? (
        <p>未拆分首 token 与解码</p>
      ) : null}
      {stack.length > 1 ? <p>该位置有 {stack.length} 条重叠记录</p> : null}
    </>
  )
}

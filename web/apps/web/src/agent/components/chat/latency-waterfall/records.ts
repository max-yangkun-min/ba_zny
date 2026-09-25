/**
 * 瀑布记录映射：把投影 turn 列表拍平成三条泳道上的纯记录。
 *
 * 这一层不做任何坐标计算，只负责「有哪些记录、谁属于谁、真实起止是什么」。
 * 坐标与压缩在 `coordinates.ts`，两者都不依赖 React，便于单独回归（#2581 B1）。
 */

import type { TurnProjection } from "../../../schemas/projection"
import { formatToolName } from "@blade-hq/agent-react/internal"

export type WaterfallLane = "input" | "model" | "tool"

export type WaterfallKind =
  | "user"
  | "context"
  | "notification"
  | "model"
  | "compaction"
  | "tool"
  | "subagent"

export function modelRecordId(turnId: string): string {
  return `model:request:${turnId}`
}

export function compactionRecordId(turnId: string): string {
  return `model:compaction:${turnId}`
}

export function inputRecordId(turnId: string): string {
  return `input:${turnId}`
}

export function toolRecordId(turnId: string, toolCallId: string): string {
  return `tool:call:${turnId}:${toolCallId}`
}

export function subagentRecordId(
  turnId: string,
  toolCallId: string,
  runId: string,
): string {
  return `tool:subagent:${turnId}:${toolCallId}:${runId}`
}

export interface WaterfallRecord {
  /** 稳定复合 ID：分页 prepend 后仍能保持选中，不能靠数组下标。 */
  id: string
  lane: WaterfallLane
  kind: WaterfallKind
  label: string
  /** 真实起点（毫秒）。null 表示缺失，时间模式不画它。 */
  startMs: number | null
  /** 真实时长（毫秒）。null 表示未知或纯点记录，不用 0 冒充。 */
  durationMs: number | null
  /** 稳定展示顺序，等宽模式直接用它。 */
  ordinal: number
  /** 关联的投影记录，供交互定位。 */
  turnId: string
  loopId: string
  toolCallId: string | null
  status: string | null
  /** 模型记录的有效首 token 拆分；只有两段都有效时才有值。 */
  firstTokenMs: number | null
  streamDurationMs: number | null
  /** 用于 tooltip 的补充信息。 */
  detail: string | null
}

function parseInstant(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !value) return null
  const parsed = Date.parse(value)
  // NaN、无效 ISO 一律当缺失，不能让一个坏值污染整个时间域。
  if (!Number.isFinite(parsed)) return null
  return parsed
}

function nonNegative(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  return value
}

/**
 * 三泳道记录。用户与 context 以真实事件发生时间为点，不虚构时长。
 */
export function buildWaterfallRecords(
  turns: TurnProjection[],
  options: { toolLabel?: (name: string) => string } = {},
): WaterfallRecord[] {
  const label = options.toolLabel ?? formatToolName
  const records: WaterfallRecord[] = []
  let ordinal = 0

  const push = (record: Omit<WaterfallRecord, "ordinal">) => {
    records.push({ ...record, ordinal })
    ordinal += 1
  }

  for (const turn of turns) {
    const turnId = turn.turn_id
    const loopId = turn.loop_id || "root"
    const startMs = parseInstant(turn.started_at)

    if (turn.kind === "compaction") {
      push({
        id: compactionRecordId(turnId),
        lane: "model",
        kind: "compaction",
        label: "上下文压缩",
        startMs,
        durationMs: nonNegative(turn.duration_ms ?? null),
        turnId,
        loopId,
        toolCallId: null,
        status: turn.status ?? null,
        firstTokenMs: null,
        streamDurationMs: null,
        detail: turn.failure_reason ?? null,
      })
      continue
    }

    if (turn.kind === "context") {
      push({
        id: inputRecordId(turnId),
        lane: "input",
        kind: "context",
        label: turn.context_name || turn.context_kind || "上下文",
        startMs,
        // context 是输入点，没有跨度。
        durationMs: null,
        turnId,
        loopId,
        toolCallId: null,
        status: null,
        firstTokenMs: null,
        streamDurationMs: null,
        detail: turn.context_kind ?? null,
      })
      continue
    }

    if (turn.role === "user") {
      push({
        id: inputRecordId(turnId),
        lane: "input",
        kind: "user",
        label: "用户消息",
        startMs,
        durationMs: null,
        turnId,
        loopId,
        toolCallId: null,
        status: null,
        firstTokenMs: null,
        streamDurationMs: null,
        detail: null,
      })
      continue
    }

    if (turn.role === "system") {
      push({
        id: inputRecordId(turnId),
        lane: "input",
        kind: "notification",
        label: turn.display_title || "系统通知",
        startMs,
        durationMs: null,
        turnId,
        loopId,
        toolCallId: null,
        status: turn.status ?? null,
        firstTokenMs: null,
        streamDurationMs: null,
        detail: turn.display_summary ?? null,
      })
      continue
    }

    if (turn.role !== "assistant") continue

    const firstTokenMs = nonNegative(turn.first_token_ms ?? null)
    const streamDurationMs = nonNegative(turn.stream_duration_ms ?? null)
    // 只承认生产者上报的起点：旧会话（或只在浏览器里见过的事件时间）没有真实
    // 时序，时间模式要把它算作"起点未知"而不是拿落盘/浏览器时刻冒充（#2581 I2）。
    const hasRealTiming = turn.has_reported_timing === true
    push({
      id: modelRecordId(turnId),
      lane: "model",
      kind: "model",
      label: turn.model ? `模型请求 · ${turn.model}` : "模型请求",
      startMs: hasRealTiming ? startMs : null,
      durationMs: nonNegative(turn.duration_ms ?? null),
      turnId,
      loopId,
      toolCallId: null,
      status: turn.status ?? null,
      // 只有两段都有效才是可用拆分样本；否则显示未拆分的已知总区间。
      firstTokenMs:
        firstTokenMs !== null && streamDurationMs !== null ? firstTokenMs : null,
      streamDurationMs:
        firstTokenMs !== null && streamDurationMs !== null ? streamDurationMs : null,
      detail: turn.status === "streaming" ? "进行中" : null,
    })

    for (const toolCall of turn.tool_calls) {
      const toolStartMs = parseInstant(toolCall.started_at ?? null)
      push({
        id: toolRecordId(turnId, toolCall.id),
        lane: "tool",
        kind: "tool",
        label: label(toolCall.tool_name) || toolCall.display_name || "工具",
        startMs: toolStartMs,
        durationMs: nonNegative(toolCall.duration_ms ?? null),
        turnId,
        loopId,
        toolCallId: toolCall.id,
        status: toolCall.status ?? null,
        firstTokenMs: null,
        streamDurationMs: null,
        detail: toolCall.display_name || null,
      })

      // 子运行外层区间：只展示，不参与模型/工具样本累加。
      for (const [index, run] of (toolCall.subagent_runs ?? []).entries()) {
        push({
          id: subagentRecordId(turnId, toolCall.id, run.run_id || String(index)),
          lane: "tool",
          kind: "subagent",
          label: `子智能体${toolCall.display_name ? ` · ${toolCall.display_name}` : ""}`,
          startMs: parseInstant(run.started_at ?? null),
          durationMs: nonNegative(run.duration_ms ?? null),
          turnId,
          loopId: run.loop_id || loopId,
          toolCallId: toolCall.id,
          status: run.status ?? null,
          firstTokenMs: null,
          streamDurationMs: null,
          detail: null,
        })
      }
    }
  }

  return records
}

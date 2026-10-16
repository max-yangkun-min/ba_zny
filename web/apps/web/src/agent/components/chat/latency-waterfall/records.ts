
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
  id: string
  lane: WaterfallLane
  kind: WaterfallKind
  label: string
  startMs: number | null
  durationMs: number | null
  ordinal: number
  turnId: string
  loopId: string
  toolCallId: string | null
  status: string | null
  firstTokenMs: number | null
  streamDurationMs: number | null
  detail: string | null
}

function parseInstant(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !value) return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  return parsed
}

function nonNegative(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  return value
}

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

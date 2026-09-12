import { inferToolStatus } from "../../schemas/message"
import type {
  ContentBlock,
  MemoryRef,
  ToolCallProjection,
  TurnProjection,
} from "../../schemas/projection"

export interface TurnState {
  turnId: string
  loopId: string
  role: "user" | "assistant" | "system"
  model: string | null
  startedAt: number
  contextWindow: number
  blocks: ContentBlock[]
  toolCalls: ToolCallProjection[]
  usage: Record<string, unknown> | null
  responseDone: boolean
  firstTokenMs: number | null
  streamDurationMs: number | null
  firstTokenDeliveryMs: number | null
  /** 生产者上报的模型请求时序；缺失时保持 null，不用浏览器时间补（#2581 A1/I1）。 */
  modelStartedAt: string | null
  modelDurationMs: number | null
  modelStartedAtReported: boolean
  memoryRefs: MemoryRef[] | null
  parentForkToolCallId: string | null
}

export function createTurnState(
  turnId: string,
  loopId: string,
  opts: {
    model?: string | null
    contextWindow?: number
    memoryRefs?: MemoryRef[] | null
  } = {},
): TurnState {
  return {
    turnId,
    loopId,
    role: "assistant",
    model: opts.model ?? null,
    startedAt: Date.now(),
    contextWindow: opts.contextWindow ?? 0,
    blocks: [],
    toolCalls: [],
    usage: null,
    responseDone: false,
    firstTokenMs: null,
    streamDurationMs: null,
    firstTokenDeliveryMs: null,
    modelStartedAt: null,
    modelDurationMs: null,
    modelStartedAtReported: false,
    memoryRefs: opts.memoryRefs ?? null,
    parentForkToolCallId: null,
  }
}

export function snapshot(
  state: TurnState,
  sequence: number,
  status: TurnProjection["status"],
): TurnProjection {
  return {
    id: state.turnId,
    sequence,
    turn_id: state.turnId,
    loop_id: state.loopId,
    kind: "message",
    role: state.role,
    status,
    blocks: [...state.blocks],
    tool_calls: [...state.toolCalls],
    model: state.model,
    usage: state.usage ? { ...state.usage } : null,
    duration_ms: state.modelDurationMs,
    first_token_ms: state.firstTokenMs,
    stream_duration_ms: state.streamDurationMs,
    first_token_delivery_ms: state.firstTokenDeliveryMs,
    started_at: state.modelStartedAt ?? new Date(state.startedAt).toISOString(),
    // 没有 payload 上报时用的是 loop:turn 的浏览器事件时间，标记出来供瀑布区分。
    has_reported_timing: state.modelStartedAtReported,
    context_window: state.contextWindow,
    memory_refs: state.memoryRefs,
    parent_fork_tool_call_id: state.parentForkToolCallId,
  }
}

export const PAUSE_TOOL_NAMES = new Set(["AskUserQuestion", "ExitPlanMode"])

export function toolStatusFromResult(result: unknown): ToolCallProjection["status"] {
  const text =
    typeof result === "string"
      ? result
      : Array.isArray(result)
        ? result
            .filter(
              (p): p is { type: string; text: string } =>
                typeof p === "object" && p !== null && p.type === "text",
            )
            .map((p) => p.text ?? "")
            .join("\n")
        : String(result ?? "")
  return inferToolStatus(text)
}

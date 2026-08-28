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
    duration_ms: Math.max(0, Date.now() - state.startedAt),
    first_token_ms: state.firstTokenMs,
    stream_duration_ms: state.streamDurationMs,
    first_token_delivery_ms: state.firstTokenDeliveryMs,
    started_at: new Date(state.startedAt).toISOString(),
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

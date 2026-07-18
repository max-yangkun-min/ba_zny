import type {
  ContentBlock,
  ToolCallProjection,
  TurnProjection,
} from "../../../react/schemas/projection"
import { inferToolStatus } from "../../../react/schemas/message"
import {
  applyAskUserPauseToTurn,
  applyChildPauseToParent,
  buildCompactionTurn,
  setToolCallStatus,
} from "./helpers"

export interface RawHistoryEntry {
  id?: string
  kind?: string
  loop_name?: string
  message?: Record<string, unknown>
  data?: Record<string, unknown>
  timestamp?: string
  [key: string]: unknown
}

/** Rebuild completed UI turns from raw persisted history entries. */
export function projectHistory(entries: RawHistoryEntry[]): TurnProjection[] {
  const turns: TurnProjection[] = []
  const toolOwners = new Map<string, TurnProjection>()
  const latestAssistantByLoop = new Map<string, TurnProjection>()
  const pendingChildPauses = new Map<
    string,
    { childLoopId: string; parentLoopId: string; parentToolCallId: string }
  >()
  const answeredToolCallIds = new Set<string>()
  let sequence = 0

  for (const entry of entries) {
    const kind = String(entry.kind ?? "")
    const loopId = String(entry.loop_name ?? "root")
    const id = String(entry.id ?? `history-${sequence + 1}`)
    if (kind === "message" && isRecord(entry.message)) {
      const message = entry.message
      const role = String(message.role ?? "")
      if (role === "tool") {
        const toolCallId = String(message.tool_call_id ?? "")
        const owner = toolOwners.get(toolCallId)
        const toolCall = owner?.tool_calls.find((item) => item.id === toolCallId)
        if (owner && toolCall) {
          toolCall.status = message._error
            ? "error"
            : inferToolStatus(String(message.content ?? ""))
          toolCall.result = message.content ?? ""
          owner.blocks.push({
            type: "tool_result",
            content: message.content ?? "",
            tool_call_id: toolCallId,
          })
        }
        continue
      }
      if (role !== "user" && role !== "assistant" && role !== "system") continue

      const toolCalls = role === "assistant" ? buildToolCalls(message.tool_calls) : []
      const blocks = buildBlocks(message, toolCalls)
      const turn: TurnProjection = {
        id,
        sequence: ++sequence,
        turn_id: id,
        loop_id: loopId,
        kind: "message",
        role,
        status: message._error ? "failed" : "completed",
        blocks,
        tool_calls: toolCalls,
        model: stringOrNull(message.model),
        usage: isRecord(message._usage) ? { ...message._usage } : null,
        duration_ms: numberOrZero(message._duration_ms),
        started_at: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
      }
      turns.push(turn)
      if (role === "assistant") latestAssistantByLoop.set(loopId, turn)
      if (role === "user") latestAssistantByLoop.delete(loopId)
      for (const toolCall of toolCalls) toolOwners.set(toolCall.id, turn)
      continue
    }

    if (kind === "mode_change") {
      turns.push(markerTurn(id, ++sequence, loopId, "mode_change", entry.data ?? {}))
    } else if (kind === "plan_status") {
      const data = entry.data ?? {}
      turns.push(
        markerTurn(id, ++sequence, loopId, "plan_status", {
          plan_yaml: data.plan_yaml ?? "",
          statuses: data.statuses ?? data._statuses ?? {},
        }),
      )
    } else if (kind === "tool_ui" || kind === "tool_bridge") {
      const data = entry.data ?? {}
      const toolCallId = String(data.tool_call_id ?? "")
      const owner = toolOwners.get(toolCallId) ?? findLatestAssistant(turns, loopId)
      const content = kind === "tool_ui" ? data.ui : data.bridge
      if (owner && content !== undefined) {
        owner.blocks.push({
          type: kind,
          content,
          tool_call_id: toolCallId || null,
        })
      }
    } else if (kind === "compaction" || kind === "tool_result_archive") {
      const data = entry.data ?? {}
      const compactionId = String(data.compaction_id ?? entry.id ?? `history-${sequence + 1}`)
      let content = isRecord(entry.message) ? entry.message.content : undefined
      if (kind === "tool_result_archive") {
        const archivedCount = Array.isArray(data.archived_files) ? data.archived_files.length : 0
        content = `<compaction-summary>\n已归档 ${archivedCount} 个大型工具结果。\n</compaction-summary>`
      }
      turns.push(
        buildCompactionTurn(++sequence, compactionId, loopId, "completed", {
          ...data,
          content,
        }),
      )
    } else if (kind === "child_pause") {
      const data = entry.data ?? {}
      const sourceLoop = isRecord(data.source_loop) ? data.source_loop : {}
      const childLoopId = String(data.child_loop_name ?? sourceLoop.name ?? "")
      const childToolCallId = String(data.child_pause_tool_call_id ?? "")
      const parentToolCallId = String(data.parent_fork_tool_call_id ?? "")
      const pauseToolData = isRecord(data.pause_tool_data) ? data.pause_tool_data : {}
      const description = String(sourceLoop.description ?? "")
      applyAskUserPauseToTurn(
        latestAssistantByLoop.get(childLoopId),
        pauseToolData,
        childToolCallId,
        childLoopId,
        description,
        (name) => name,
      )
      applyChildPauseToParent(
        latestAssistantByLoop.get(loopId),
        parentToolCallId,
        childLoopId,
        childToolCallId,
        description,
        (name) => name,
      )
      if (childToolCallId) {
        pendingChildPauses.set(childToolCallId, {
          childLoopId,
          parentLoopId: loopId,
          parentToolCallId,
        })
      }
    } else if (kind === "ask_user_answer") {
      const data = entry.data ?? {}
      const toolCallId = String(data.tool_call_id ?? "")
      if (toolCallId) answeredToolCallIds.add(toolCallId)
      const pending = pendingChildPauses.get(toolCallId)
      if (pending) {
        setToolCallStatus(latestAssistantByLoop.get(pending.childLoopId), toolCallId, "done", null, null)
        setToolCallStatus(
          latestAssistantByLoop.get(pending.parentLoopId),
          pending.parentToolCallId,
          "done",
          null,
          null,
        )
        pendingChildPauses.delete(toolCallId)
      } else {
        setToolCallStatus(latestAssistantByLoop.get(loopId), toolCallId, "done", null, null)
      }
      turns.push(
        markerTurn(
          id,
          ++sequence,
          loopId,
          "ask_user_answer",
          data,
          toolCallId || null,
        ),
      )
    }
  }

  const rootTurn = latestAssistantByLoop.get("root")
  if (rootTurn) {
    for (const toolCall of rootTurn.tool_calls) {
      if (answeredToolCallIds.has(toolCall.id)) continue
      const normalizedName = toolCall.tool_name.split(":").pop()
      if (normalizedName !== "AskUserQuestion") continue
      if (toolCall.status === "error" || toolCall.status === "cancelled") continue
      applyAskUserPauseToTurn(
        rootTurn,
        {
          name: toolCall.tool_name,
          tool_call_id: toolCall.id,
          arguments: buildAskUserPauseArguments(toolCall),
        },
        toolCall.id,
        "",
        "",
        (name) => name,
      )
    }
  }
  return turns
}

function buildAskUserPauseArguments(toolCall: ToolCallProjection): Record<string, unknown> {
  const argumentsPayload = parseToolArguments(toolCall.arguments)
  if (typeof toolCall.result !== "string") return argumentsPayload
  const resultPayload = parseToolArguments(toolCall.result)
  if (Array.isArray(resultPayload.questions)) {
    return { ...argumentsPayload, questions: resultPayload.questions }
  }
  return argumentsPayload
}

function parseToolArguments(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function buildToolCalls(value: unknown): ToolCallProjection[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).map((raw) => {
    const fn = isRecord(raw.function) ? raw.function : {}
    const name = String(fn.name ?? "")
    return {
      id: String(raw.id ?? ""),
      tool_name: name,
      display_name: String(raw.display_name ?? name),
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      status: "running",
      result: null,
    }
  })
}

function buildBlocks(
  message: Record<string, unknown>,
  toolCalls: ToolCallProjection[],
): ContentBlock[] {
  const displayContent = message.role === "user" ? message._display_content : undefined
  const stored = message._blocks
  const blocks: ContentBlock[] = []
  if (displayContent !== undefined) {
    blocks.push({ type: "text", content: displayContent })
  } else if (Array.isArray(stored)) {
    for (const raw of stored) {
      if (!isRecord(raw)) continue
      const type = String(raw.type ?? "")
      if (type === "thinking") blocks.push({ type, content: raw.thinking ?? raw.content ?? "" })
      if (type === "text") blocks.push({ type, content: raw.text ?? raw.content ?? "" })
    }
  } else if (message.content !== undefined && message.content !== "") {
    blocks.push({ type: "text", content: message.content })
  }
  for (const toolCall of toolCalls) {
    blocks.push({
      type: "tool_use",
      content: { name: toolCall.tool_name, arguments: toolCall.arguments },
      tool_call_id: toolCall.id,
    })
  }
  return blocks
}

function markerTurn(
  id: string,
  sequence: number,
  loopId: string,
  type: "mode_change" | "plan_status" | "ask_user_answer",
  content: Record<string, unknown>,
  toolCallId: string | null = null,
): TurnProjection {
  return {
    id,
    sequence,
    turn_id: id,
    loop_id: loopId,
    kind: type as TurnProjection["kind"],
    role: "system",
    status: "completed",
    blocks: [{ type, content, tool_call_id: toolCallId }],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" ? value : 0
}

function findLatestAssistant(
  turns: TurnProjection[],
  loopId: string,
): TurnProjection | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.role === "assistant" && turn.loop_id === loopId) return turn
  }
  return undefined
}

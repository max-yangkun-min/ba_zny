/**
 * Plays a sequence of MockEvents as a static AgentSession (sessionRegistry.registerStatic),
 * simulating the turn projection stream for UI development without a backend.
 */
import { AgentSession } from "@blade-hq/agent-client"
import type { TurnProjection } from "@/agent"
import { sessionRegistry, useSessionStore } from "@/agent"
import type { MockEvent } from "./chat-mock"

const pendingTurns = new Map<string, TurnProjection>()
const turnCounters = new Map<string, number>()

/** 每个模拟会话的回合列表与流式标记；每次变化都重新登记一个静态会话实例。 */
const mockTurns = new Map<string, TurnProjection[]>()
const mockStreaming = new Map<string, boolean>()

function publish(sessionId: string) {
  sessionRegistry.registerStatic(
    sessionId,
    AgentSession.fromTurns(sessionId, mockTurns.get(sessionId) ?? [], {
      isStreaming: mockStreaming.get(sessionId) ?? false,
    }),
  )
}

function upsertMockTurn(sessionId: string, turn: TurnProjection) {
  const turns = [...(mockTurns.get(sessionId) ?? [])]
  const index = turns.findIndex((item) => item.turn_id === turn.turn_id)
  if (index >= 0) turns[index] = turn
  else turns.push(turn)
  mockTurns.set(sessionId, turns)
  publish(sessionId)
}

/** 清空一个模拟会话（切换场景 / 重置）。 */
export function resetMockSession(sessionId: string) {
  for (const key of [...pendingTurns.keys()]) {
    if (key.startsWith(`${sessionId}:`)) pendingTurns.delete(key)
  }
  turnCounters.delete(sessionId)
  mockTurns.set(sessionId, [])
  mockStreaming.set(sessionId, false)
  publish(sessionId)
}

function nextTurnId(sessionId: string, loopId: string) {
  const current = turnCounters.get(sessionId) ?? 0
  const next = current + 1
  turnCounters.set(sessionId, next)
  return `${loopId}:${next}`
}

function getOrCreatePendingTurn(sessionId: string, loopId = "root") {
  const key = `${sessionId}:${loopId}`
  const existing = pendingTurns.get(key)
  if (existing) return existing
  const turnId = nextTurnId(sessionId, loopId)
  const turn: TurnProjection = {
    id: turnId,
    turn_id: turnId,
    sequence: (mockTurns.get(sessionId) ?? []).length + 1,
    loop_id: loopId,
    role: "assistant",
    status: "streaming",
    blocks: [],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  }
  pendingTurns.set(key, turn)
  return turn
}

function persistPendingTurn(sessionId: string, loopId = "root") {
  const turn = getOrCreatePendingTurn(sessionId, loopId)
  upsertMockTurn(sessionId, { ...turn, blocks: [...turn.blocks], tool_calls: turn.tool_calls.map((call) => ({ ...call })) })
}

function completePendingTurn(sessionId: string, loopId = "root") {
  const key = `${sessionId}:${loopId}`
  const turn = pendingTurns.get(key)
  if (!turn) return
  turn.status = "completed"
  upsertMockTurn(sessionId, { ...turn, blocks: [...turn.blocks], tool_calls: turn.tool_calls.map((call) => ({ ...call })) })
  pendingTurns.delete(key)
}

/**
 * @param speed - 播放速度倍率，默认 3（即所有间隔放大 3 倍）。值越大越慢。
 */
export function playEvents(
  sessionId: string,
  events: MockEvent[],
  signal?: AbortSignal,
  speed = 3,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let idx = 0

    function next() {
      if (signal?.aborted || idx >= events.length) {
        resolve()
        return
      }

      const event = events[idx++]
      const gap = event.delay - (idx > 1 ? events[idx - 2].delay : 0)

      setTimeout(
        () => {
          if (signal?.aborted) {
            resolve()
            return
          }
          dispatch(sessionId, event)
          next()
        },
        gap * speed,
      )
    }

    next()
  })
}

function dispatch(sessionId: string, event: MockEvent) {
  switch (event.type) {
    case "streaming:start":
      mockStreaming.set(sessionId, true)
      publish(sessionId)
      break

    case "streaming:stop":
      mockStreaming.set(sessionId, false)
      publish(sessionId)
      completePendingTurn(sessionId)
      break

    case "user_message": {
      const turnId = nextTurnId(sessionId, "user")
      upsertMockTurn(sessionId, {
        id: turnId,
        turn_id: turnId,
        sequence: (mockTurns.get(sessionId) ?? []).length + 1,
        loop_id: "root",
        role: "user",
        status: "completed",
        blocks: [{ type: "text", content: event.content }],
        tool_calls: [],
        model: null,
        usage: null,
        duration_ms: 0,
      })
      break
    }

    case "delta": {
      const loopId = event.loopName ?? "root"
      const turn = getOrCreatePendingTurn(sessionId, loopId)
      const existing = turn.blocks.find((block) => block.type === "text")
      if (existing && typeof existing.content === "string") {
        existing.content += event.content
      } else {
        turn.blocks.push({ type: "text", content: event.content })
      }
      persistPendingTurn(sessionId, loopId)
      break
    }

    case "reasoning_delta": {
      const loopId = event.loopName ?? "root"
      const turn = getOrCreatePendingTurn(sessionId, loopId)
      const existing = turn.blocks.find((block) => block.type === "thinking")
      if (existing && typeof existing.content === "string") {
        existing.content += event.content
      } else {
        turn.blocks.push({ type: "thinking", content: event.content })
      }
      persistPendingTurn(sessionId, loopId)
      break
    }

    case "tool_call_created": {
      const loopId = event.loopName ?? "root"
      const turn = getOrCreatePendingTurn(sessionId, loopId)
      turn.tool_calls.push({
        id: event.id,
        tool_name: event.name,
        display_name: "",
        arguments: event.arguments,
        status: "pending",
        result: null,
      })
      turn.blocks.push({
        type: "tool_use",
        content: event.arguments,
        tool_call_id: event.id,
        tool_name: event.name,
      })
      persistPendingTurn(sessionId, loopId)
      break
    }

    case "tool_result": {
      const loopId = event.loopName ?? "root"
      const turn = getOrCreatePendingTurn(sessionId, loopId)
      const toolCall = turn.tool_calls.find((item) => item.id === event.toolCallId)
      if (toolCall) {
        toolCall.status = "done"
        toolCall.result = event.content
      }
      turn.blocks.push({
        type: "tool_result",
        content: event.content,
        tool_call_id: event.toolCallId,
        tool_name: event.name,
      })
      // Complete this turn only when all tool calls have results,
      // so multi-tool responses don't lose later tool_result events.
      // Keep turns with pause tools (ExitPlanMode, AskUserQuestion) open
      // to match production projection behavior.
      const PAUSE_TOOLS = new Set(["ExitPlanMode", "AskUserQuestion"])
      const allDone = turn.tool_calls.every((tc) => tc.status !== "pending")
      const hasPauseTool = turn.tool_calls.some((tc) => PAUSE_TOOLS.has(tc.tool_name))
      if (allDone && !hasPauseTool) {
        completePendingTurn(sessionId, loopId)
      } else {
        persistPendingTurn(sessionId, loopId)
      }
      break
    }

    case "response_done": {
      const loopId = event.loopName ?? "root"
      const turn = getOrCreatePendingTurn(sessionId, loopId)
      if (event.content && !turn.blocks.some((block) => block.type === "text")) {
        turn.blocks.push({ type: "text", content: event.content })
      }
      if (event.reasoning && !turn.blocks.some((block) => block.type === "thinking")) {
        turn.blocks.push({ type: "thinking", content: event.reasoning })
      }
      // Upsert tool_calls: merge response_done data while preserving status/result
      // from earlier tool_call_created + tool_result events.
      if (event.toolCalls?.length) {
        for (const tc of event.toolCalls) {
          const existing = turn.tool_calls.find((t) => t.id === tc.id)
          if (existing) {
            // Backfill arguments but keep status/result from tool_result
            existing.arguments = tc.function.arguments
          } else {
            turn.tool_calls.push({
              id: tc.id,
              tool_name: tc.function.name,
              display_name: "",
              arguments: tc.function.arguments,
              status: "pending",
              result: null,
            })
          }
        }
      }
      persistPendingTurn(sessionId, loopId)
      break
    }

    case "agent_start":
      getOrCreatePendingTurn(sessionId, event.loopName)
      break

    case "agent_end":
      completePendingTurn(sessionId, event.loopName)
      break

    case "error": {
      // 错误说明挂在最新一个回合上（与历史里失败回合的错误说明同一种呈现）
      const turns = mockTurns.get(sessionId) ?? []
      const latest = turns.at(-1)
      if (latest) upsertMockTurn(sessionId, { ...latest, status: "failed", error_message: event.message })
      break
    }

    case "mark_interrupted":
      mockTurns.set(
        sessionId,
        (mockTurns.get(sessionId) ?? []).map((turn) =>
          turn.status !== "streaming"
            ? turn
            : {
                ...turn,
                status: "interrupted" as const,
                tool_calls: turn.tool_calls.map((call) =>
                  call.status === "pending" || call.status === "awaiting_answer"
                    ? { ...call, status: "cancelled" as const }
                    : call,
                ),
              },
        ),
      )
      publish(sessionId)
      break

    case "mode_change":
      useSessionStore.getState().setMode(sessionId, event.to)
      {
        const turnId = nextTurnId(sessionId, "root")
        upsertMockTurn(sessionId, {
          id: turnId,
          turn_id: turnId,
          sequence: (mockTurns.get(sessionId) ?? []).length + 1,
          loop_id: "root",
          role: "assistant",
          status: "completed",
          blocks: [{ type: "mode_change", content: { from: event.from, to: event.to } }],
          tool_calls: [],
          model: null,
          usage: null,
          duration_ms: 0,
        })
      }
      break
  }
}

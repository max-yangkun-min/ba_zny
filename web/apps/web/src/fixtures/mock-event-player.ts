/**
 * Plays a sequence of MockEvents into the Zustand stores,
 * simulating the turn projection stream for UI development.
 */
import type { TurnProjection } from "@blade-hq/agent-kit/react"
import { useChatStore, useSessionStore } from "@blade-hq/agent-kit/react"
import type { MockEvent } from "./chat-mock"

const pendingTurns = new Map<string, TurnProjection>()
const turnCounters = new Map<string, number>()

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
    sequence: (useChatStore.getState().turns[sessionId] ?? []).length + 1,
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
  useChatStore.getState().upsertTurn(sessionId, { ...turn })
}

function completePendingTurn(sessionId: string, loopId = "root") {
  const key = `${sessionId}:${loopId}`
  const turn = pendingTurns.get(key)
  if (!turn) return
  turn.status = "completed"
  useChatStore.getState().upsertTurn(sessionId, { ...turn })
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
  const store = useChatStore.getState()

  switch (event.type) {
    case "streaming:start":
      store.setStreaming(sessionId, true)
      break

    case "streaming:stop":
      store.setStreaming(sessionId, false)
      completePendingTurn(sessionId)
      break

    case "user_message":
      store.addUserMessage(sessionId, event.content)
      break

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

    case "error":
      store.addErrorMessage(sessionId, event.message)
      break

    case "mark_interrupted":
      store.markInterrupted(sessionId)
      break

    case "planning_enter":
      useSessionStore.getState().setMode(sessionId, "planning")
      {
        const turnId = nextTurnId(sessionId, "root")
      store.upsertTurn(sessionId, {
        id: turnId,
        turn_id: turnId,
        sequence: (store.turns[sessionId] ?? []).length + 1,
        loop_id: "root",
        role: "assistant",
        status: "completed",
        blocks: [{ type: "planning_enter", content: "" }],
        tool_calls: [],
        model: null,
        usage: null,
        duration_ms: 0,
      })
      }
      break

    case "planning_exit":
      useSessionStore.getState().setMode(sessionId, "executing")
      {
        const turnId = nextTurnId(sessionId, "root")
      store.upsertTurn(sessionId, {
        id: turnId,
        turn_id: turnId,
        sequence: (store.turns[sessionId] ?? []).length + 1,
        loop_id: "root",
        role: "assistant",
        status: "completed",
        blocks: [{ type: "planning_exit", content: "" }],
        tool_calls: [],
        model: null,
        usage: null,
        duration_ms: 0,
      })
      }
      break
  }
}

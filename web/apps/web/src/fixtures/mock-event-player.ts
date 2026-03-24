/**
 * Plays a sequence of MockEvents into the Zustand stores,
 * simulating the Socket.IO event stream for UI development.
 */
import { useChatStore } from "@agent/core"
import type { MockEvent } from "./chat-mock"

export function playEvents(
  sessionId: string,
  events: MockEvent[],
  signal?: AbortSignal,
): Promise<void> {
  const store = useChatStore.getState

  return new Promise<void>((resolve) => {
    let idx = 0

    function next() {
      if (signal?.aborted || idx >= events.length) {
        resolve()
        return
      }

      const event = events[idx++]

      setTimeout(
        () => {
          if (signal?.aborted) {
            resolve()
            return
          }
          dispatch(sessionId, event, store)
          next()
        },
        event.delay - (idx > 1 ? events[idx - 2].delay : 0),
      )
    }

    next()
  })
}

function dispatch(sessionId: string, event: MockEvent, store: typeof useChatStore.getState) {
  const s = store()

  switch (event.type) {
    case "streaming:start":
      s.setStreaming(sessionId, true)
      break

    case "streaming:stop":
      s.setStreaming(sessionId, false)
      break

    case "user_message":
      s.addUserMessage(sessionId, event.content)
      break

    case "delta":
      s.appendDelta(sessionId, event.content, event.loopName)
      break

    case "reasoning_delta":
      s.appendReasoningDelta(sessionId, event.content, event.loopName)
      break

    case "tool_call_created":
      s.addPendingToolCall(sessionId, {
        id: event.id,
        index: event.index,
        loop_name: event.loopName,
        function: { name: event.name, arguments: event.arguments },
      })
      break

    case "tool_result":
      s.appendToolResult(sessionId, {
        tool_call_id: event.toolCallId,
        loop_name: event.loopName,
        function: { name: event.name },
        content: event.content,
      })
      break

    case "response_done":
      s.finalizeAssistantMessage(sessionId, {
        role: "assistant",
        content: event.content ?? null,
        reasoning: event.reasoning ?? null,
        loop_name: event.loopName,
        tool_calls: event.toolCalls,
      })
      break

    case "agent_start":
      s.registerAgentLoop(sessionId, event.loopName, {
        toolCallId: event.toolCallId,
        description: event.description,
        status: "running",
      })
      break

    case "agent_end":
      s.updateAgentLoopStatus(sessionId, event.loopName, event.ok ? "done" : "error")
      break

    case "error":
      s.addErrorMessage(sessionId, event.message)
      break

    case "mark_interrupted":
      s.markInterrupted(sessionId)
      break
  }
}

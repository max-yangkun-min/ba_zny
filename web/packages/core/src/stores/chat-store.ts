import { create } from "zustand"
import type { ChatMessage, ToolCallInfo } from "../schemas/message"

// Internal type: extends ChatMessage with streaming metadata.
// _pending = true means this message is still being built during streaming.
// _turnIdx ties a message to a specific streaming turn (used to merge late tool_call events).
type MsgInternal = ChatMessage & { _pending?: boolean; _turnIdx?: number }

interface LlmResponseData {
  role: string
  content?: string | null
  reasoning?: string | null
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
}

interface ChatState {
  messages: Record<string, MsgInternal[]>
  isStreaming: Record<string, boolean>
  streamingText: Record<string, string>
  streamingReasoning: Record<string, string>
  // Increments each time a new streaming turn starts. Used to match late tool_call events
  // to the correct assistant message even after finalizeAssistantMessage has run.
  turnIdx: Record<string, number>

  addUserMessage: (sessionId: string, content: string) => void
  appendDelta: (sessionId: string, content: string) => void
  appendReasoningDelta: (sessionId: string, content: string) => void
  addPendingToolCall: (
    sessionId: string,
    data: { id: string; index: number; function: { name: string; arguments: string } },
  ) => void
  appendToolResult: (
    sessionId: string,
    data: { tool_call_id: string; function: { name: string }; content: string },
  ) => void
  finalizeAssistantMessage: (sessionId: string, data: LlmResponseData) => void
  addErrorMessage: (sessionId: string, content: string) => void
  setStreaming: (sessionId: string, streaming: boolean) => void
  setMessages: (sessionId: string, msgs: ChatMessage[]) => void
  clearMessages: (sessionId: string) => void
}

function getMsgs(state: ChatState, sessionId: string): MsgInternal[] {
  return state.messages[sessionId] ?? []
}

function withMsgs(state: ChatState, sessionId: string, msgs: MsgInternal[]): Partial<ChatState> {
  return { messages: { ...state.messages, [sessionId]: msgs } }
}

export const useChatStore = create<ChatState>()((set) => ({
  messages: {},
  isStreaming: {},
  streamingText: {},
  streamingReasoning: {},
  turnIdx: {},

  addUserMessage: (sessionId, content) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      msgs.push({ role: "user", content, timestamp: new Date().toISOString() })
      return withMsgs(state, sessionId, msgs)
    })
  },

  appendDelta: (sessionId, content) => {
    set((state) => ({
      streamingText: {
        ...state.streamingText,
        [sessionId]: (state.streamingText[sessionId] ?? "") + content,
      },
    }))
  },

  appendReasoningDelta: (sessionId, content) => {
    set((state) => ({
      streamingReasoning: {
        ...state.streamingReasoning,
        [sessionId]: (state.streamingReasoning[sessionId] ?? "") + content,
      },
    }))
  },

  addPendingToolCall: (sessionId, data) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      const last = msgs[msgs.length - 1]
      const currentTurnIdx = state.turnIdx[sessionId] ?? 0
      const toolCall: ToolCallInfo = {
        id: data.id,
        name: data.function.name,
        arguments: data.function.arguments,
        status: "pending",
      }
      // Append to the last assistant message if it belongs to the current streaming turn —
      // this covers both the normal case (_pending=true) and the race condition where
      // finalizeAssistantMessage ran first (message is finalized but shares the same _turnIdx).
      if (last?.role === "assistant" && last._turnIdx === currentTurnIdx) {
        msgs[msgs.length - 1] = { ...last, tool_calls: [...(last.tool_calls ?? []), toolCall] }
      } else {
        const streamingContent = state.streamingText[sessionId] ?? ""
        msgs.push({
          role: "assistant",
          content: streamingContent,
          tool_calls: [toolCall],
          timestamp: new Date().toISOString(),
          _pending: true,
          _turnIdx: currentTurnIdx,
        })
        return {
          ...withMsgs(state, sessionId, msgs),
          streamingText: { ...state.streamingText, [sessionId]: "" },
        }
      }
      return withMsgs(state, sessionId, msgs)
    })
  },

  appendToolResult: (sessionId, data) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i]
        if (msg.role === "assistant" && msg.tool_calls) {
          const tcIdx = msg.tool_calls.findIndex((tc) => tc.id === data.tool_call_id)
          if (tcIdx >= 0) {
            const updatedCalls = [...msg.tool_calls]
            updatedCalls[tcIdx] = { ...updatedCalls[tcIdx], result: data.content, status: "done" }
            msgs[i] = { ...msg, tool_calls: updatedCalls }
            break
          }
        }
      }
      return withMsgs(state, sessionId, msgs)
    })
  },

  finalizeAssistantMessage: (sessionId, data) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      const streamingContent = state.streamingText[sessionId] ?? ""
      const streamingReasoning = state.streamingReasoning[sessionId] ?? ""
      const currentTurnIdx = state.turnIdx[sessionId] ?? 0

      // Collect tool call results already received via appendToolResult
      const existingTcInfo: Record<string, Pick<ToolCallInfo, "result" | "status">> = {}
      for (const msg of msgs) {
        if (msg.role === "assistant" && msg.tool_calls) {
          for (const tc of msg.tool_calls) {
            existingTcInfo[tc.id] = { result: tc.result, status: tc.status }
          }
        }
      }

      // Build the finalized message from server data, stamped with the current turn index
      // so that any late llm:tool_call:created events can still find and merge into it.
      const reasoning = data.reasoning ?? streamingReasoning
      const finalMsg: MsgInternal = {
        role: "assistant",
        content: data.content ?? streamingContent ?? "",
        ...(reasoning ? { reasoning } : {}),
        timestamp: new Date().toISOString(),
        _turnIdx: currentTurnIdx,
      }
      if (data.tool_calls?.length) {
        finalMsg.tool_calls = data.tool_calls.map((tc) => {
          const existing = existingTcInfo[tc.id]
          return {
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            status: existing?.status ?? "pending",
            result: existing?.result,
          }
        })
      }

      // Replace the last _pending assistant message with the finalized one,
      // or push a new message if there was no pending one (pure text turn).
      let pendingIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "assistant" && msgs[i]._pending) {
          pendingIdx = i
          break
        }
      }
      let finalMsgs: MsgInternal[]
      if (pendingIdx >= 0) {
        finalMsgs = [...msgs.slice(0, pendingIdx), finalMsg, ...msgs.slice(pendingIdx + 1)]
      } else if (finalMsg.content || finalMsg.tool_calls?.length) {
        finalMsgs = [...msgs, finalMsg]
      } else {
        finalMsgs = msgs
      }

      return {
        ...withMsgs(state, sessionId, finalMsgs),
        streamingText: { ...state.streamingText, [sessionId]: "" },
        streamingReasoning: { ...state.streamingReasoning, [sessionId]: "" },
      }
    })
  },

  addErrorMessage: (sessionId, content) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      msgs.push({ role: "error", content, timestamp: new Date().toISOString() })
      return withMsgs(state, sessionId, msgs)
    })
  },

  setStreaming: (sessionId, streaming) => {
    set((state) => {
      const result: Partial<ChatState> = {
        isStreaming: { ...state.isStreaming, [sessionId]: streaming },
      }
      if (streaming) {
        // Advance the turn counter so this turn's assistant messages are distinguishable
        // from those of previous turns when merging late tool_call events.
        result.turnIdx = { ...state.turnIdx, [sessionId]: (state.turnIdx[sessionId] ?? 0) + 1 }
      } else {
        result.streamingText = { ...state.streamingText, [sessionId]: "" }
        result.streamingReasoning = { ...state.streamingReasoning, [sessionId]: "" }
      }
      return result
    })
  },

  setMessages: (sessionId, msgs) => {
    set((state) => withMsgs(state, sessionId, msgs))
  },

  clearMessages: (sessionId) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.messages
      return { messages: rest }
    })
  },
}))

import { create } from "zustand"
import type { ChatMessage, ToolCallInfo } from "../schemas/message"

interface ChatState {
  messages: Record<string, ChatMessage[]>
  isStreaming: Record<string, boolean>
  streamingText: Record<string, string>

  addUserMessage: (sessionId: string, content: string) => void
  appendDelta: (sessionId: string, content: string) => void
  addPendingToolCall: (
    sessionId: string,
    data: { id: string; index: number; function: { name: string; arguments: string } },
  ) => void
  appendToolResult: (
    sessionId: string,
    data: { tool_call_id: string; function: { name: string }; content: string },
  ) => void
  finalizeAssistantMessage: (
    sessionId: string,
    data: {
      role: string
      content?: string | null
      tool_calls?: { id: string; function: { name: string; arguments: string } }[]
    },
  ) => void
  setStreaming: (sessionId: string, streaming: boolean) => void
  setMessages: (sessionId: string, msgs: ChatMessage[]) => void
  clearMessages: (sessionId: string) => void
}

function getMsgs(state: ChatState, sessionId: string): ChatMessage[] {
  return state.messages[sessionId] ?? []
}

function withMsgs(state: ChatState, sessionId: string, msgs: ChatMessage[]): Partial<ChatState> {
  return { messages: { ...state.messages, [sessionId]: msgs } }
}

export const useChatStore = create<ChatState>()((set) => ({
  messages: {},
  isStreaming: {},
  streamingText: {},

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

  addPendingToolCall: (sessionId, data) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      const last = msgs[msgs.length - 1]
      const toolCall: ToolCallInfo = {
        id: data.id,
        name: data.function.name,
        arguments: data.function.arguments,
        status: "pending",
      }
      if (last?.role === "assistant" && last.tool_calls) {
        msgs[msgs.length - 1] = { ...last, tool_calls: [...last.tool_calls, toolCall] }
      } else {
        const streamingContent = state.streamingText[sessionId] ?? ""
        msgs.push({
          role: "assistant",
          content: streamingContent,
          tool_calls: [toolCall],
          timestamp: new Date().toISOString(),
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
      if (streamingContent) {
        const last = msgs[msgs.length - 1]
        if (last?.role === "assistant") {
          msgs[msgs.length - 1] = { ...last, content: data.content ?? streamingContent }
        } else {
          msgs.push({
            role: "assistant",
            content: data.content ?? streamingContent,
            timestamp: new Date().toISOString(),
          })
        }
      }
      return {
        ...withMsgs(state, sessionId, msgs),
        streamingText: { ...state.streamingText, [sessionId]: "" },
      }
    })
  },

  setStreaming: (sessionId, streaming) => {
    set((state) => {
      const result: Partial<ChatState> = {
        isStreaming: { ...state.isStreaming, [sessionId]: streaming },
      }
      if (!streaming) {
        result.streamingText = { ...state.streamingText, [sessionId]: "" }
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

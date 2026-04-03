import { create } from "zustand"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"
import { normalizeMessageContent } from "../lib/chat"
import { inferToolStatus } from "../schemas/message"
import type { ChatMessage, MessageContent, ToolCallInfo } from "../schemas/message"
import { useUiStore } from "./ui-store"

// Lazy accessor to avoid circular dependency with session-store
let _getActiveSessionId: (() => string | null) | null = null
export function setChatStoreSessionAccessor(fn: () => string | null) {
  _getActiveSessionId = fn
}

type MsgInternal = ChatMessage & { _pending?: boolean; _turnIdx?: number }

/** Normalize tool call from OpenAI format { function: { name, arguments } } to flat { name, arguments }. */
function normalizeToolCall(
  tc: ToolCallInfo & { function?: { name: string; arguments: string } },
): ToolCallInfo {
  if (tc.function) {
    return {
      id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments,
      result: tc.result,
      status: tc.status,
    }
  }
  return tc
}

interface LlmResponseData {
  role: string
  content?: MessageContent | null
  reasoning?: string | null
  loop_name?: string
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
}

export interface AgentLoopInfo {
  toolCallId: string
  description: string
  status: "running" | "done" | "error" | "cancelled"
}

interface ChatState {
  messages: Record<string, MsgInternal[]>
  askAnswers: Record<string, Record<string, AskUserAnswerData>>
  isStreaming: Record<string, boolean>
  streamingText: Record<string, string>
  streamingReasoning: Record<string, string>
  streamingLoopName: Record<string, string>
  turnIdx: Record<string, number>
  agentLoops: Record<string, Record<string, AgentLoopInfo>>

  addUserMessage: (sessionId: string, content: MessageContent) => void
  appendDelta: (sessionId: string, content: string, loopName?: string) => void
  appendReasoningDelta: (sessionId: string, content: string, loopName?: string) => void
  addPendingToolCall: (
    sessionId: string,
    data: {
      id: string
      index: number
      loop_name?: string
      function: { name: string; arguments: string }
    },
  ) => void
  appendToolResult: (
    sessionId: string,
    data: { tool_call_id: string; loop_name?: string; function: { name: string }; content: string },
  ) => void
  finalizeAssistantMessage: (sessionId: string, data: LlmResponseData) => void
  addErrorMessage: (sessionId: string, content: string) => void
  markInterrupted: (sessionId: string) => void
  markFailed: (sessionId: string) => void
  setStreaming: (sessionId: string, streaming: boolean) => void
  setMessages: (sessionId: string, msgs: ChatMessage[]) => void
  setAskAnswers: (sessionId: string, answers: Record<string, AskUserAnswerData>) => void
  addPlanningMarker: (sessionId: string, kind: "planning_enter" | "planning_exit") => void
  clearMessages: (sessionId: string) => void
  registerAgentLoop: (sessionId: string, loopName: string, info: AgentLoopInfo) => void
  updateAgentLoopStatus: (
    sessionId: string,
    loopName: string,
    status: AgentLoopInfo["status"],
  ) => void
  setAgentLoops: (sessionId: string, loops: Record<string, AgentLoopInfo>) => void
}

function getMsgs(state: ChatState, sessionId: string): MsgInternal[] {
  return state.messages[sessionId] ?? []
}

function withMsgs(state: ChatState, sessionId: string, msgs: MsgInternal[]): Partial<ChatState> {
  return { messages: { ...state.messages, [sessionId]: msgs } }
}

export const useChatStore = create<ChatState>()((set) => ({
  messages: {},
  askAnswers: {},
  isStreaming: {},
  streamingText: {},
  streamingReasoning: {},
  streamingLoopName: {},
  turnIdx: {},
  agentLoops: {},

  addUserMessage: (sessionId, content) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      msgs.push({
        role: "user",
        content: normalizeMessageContent(content),
        timestamp: new Date().toISOString(),
        loop_name: "root",
      })
      return withMsgs(state, sessionId, msgs)
    })
  },

  appendDelta: (sessionId, content, loopName = "root") => {
    set((state) => ({
      streamingText: {
        ...state.streamingText,
        [sessionId]: `${state.streamingLoopName[sessionId] === loopName ? (state.streamingText[sessionId] ?? "") : ""}${content}`,
      },
      streamingLoopName: { ...state.streamingLoopName, [sessionId]: loopName },
    }))
  },

  appendReasoningDelta: (sessionId, content, loopName = "root") => {
    set((state) => ({
      streamingReasoning: {
        ...state.streamingReasoning,
        [sessionId]: `${state.streamingLoopName[sessionId] === loopName ? (state.streamingReasoning[sessionId] ?? "") : ""}${content}`,
      },
      streamingLoopName: { ...state.streamingLoopName, [sessionId]: loopName },
    }))
  },

  addPendingToolCall: (sessionId, data) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      const currentTurnIdx = state.turnIdx[sessionId] ?? 0
      const loopName = data.loop_name ?? state.streamingLoopName[sessionId] ?? "root"
      const last = msgs[msgs.length - 1]
      const toolCall: ToolCallInfo = {
        id: data.id,
        name: data.function.name,
        arguments: data.function.arguments,
        status: "pending",
      }

      if (
        last?.role === "assistant" &&
        last._pending &&
        last._turnIdx === currentTurnIdx &&
        (last.loop_name ?? "root") === loopName
      ) {
        msgs[msgs.length - 1] = { ...last, tool_calls: [...(last.tool_calls ?? []), toolCall] }
      } else {
        msgs.push({
          role: "assistant",
          content:
            state.streamingLoopName[sessionId] === loopName
              ? (state.streamingText[sessionId] ?? "")
              : "",
          tool_calls: [toolCall],
          timestamp: new Date().toISOString(),
          _pending: true,
          _turnIdx: currentTurnIdx,
          loop_name: loopName,
        })
      }

      return {
        ...withMsgs(state, sessionId, msgs),
        streamingText: { ...state.streamingText, [sessionId]: "" },
        streamingReasoning: { ...state.streamingReasoning, [sessionId]: "" },
      }
    })
  },

  appendToolResult: (sessionId, data) => {
    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i]
        if (
          msg.role === "assistant" &&
          msg.tool_calls &&
          (data.loop_name == null || (msg.loop_name ?? "root") === data.loop_name)
        ) {
          const tcIdx = msg.tool_calls.findIndex((tc) => tc.id === data.tool_call_id)
          if (tcIdx >= 0) {
            const updatedCalls = [...msg.tool_calls]
            updatedCalls[tcIdx] = {
              ...updatedCalls[tcIdx],
              result: data.content,
              status: inferToolStatus(data.content),
            }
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
      const currentTurnIdx = state.turnIdx[sessionId] ?? 0
      const loopName = data.loop_name ?? state.streamingLoopName[sessionId] ?? "root"
      const reasoning = data.reasoning ?? state.streamingReasoning[sessionId] ?? ""

      const existingTcInfo: Record<string, Pick<ToolCallInfo, "result" | "status">> = {}
      for (const msg of msgs) {
        if (msg.role !== "assistant" || !msg.tool_calls) {
          continue
        }
        for (const tc of msg.tool_calls) {
          existingTcInfo[tc.id] = { result: tc.result, status: tc.status }
        }
      }

      const finalMsg: MsgInternal = {
        role: "assistant",
        content: normalizeMessageContent(data.content ?? state.streamingText[sessionId] ?? ""),
        ...(reasoning ? { reasoning } : {}),
        timestamp: new Date().toISOString(),
        _turnIdx: currentTurnIdx,
        loop_name: loopName,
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

      let pendingIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (
          msgs[i].role === "assistant" &&
          msgs[i]._pending &&
          (msgs[i].loop_name ?? "root") === loopName
        ) {
          pendingIdx = i
          break
        }
      }

      let finalMsgs = msgs
      if (pendingIdx >= 0) {
        finalMsgs = [...msgs.slice(0, pendingIdx), finalMsg, ...msgs.slice(pendingIdx + 1)]
      } else if (finalMsg.content || finalMsg.tool_calls?.length) {
        finalMsgs = [...msgs, finalMsg]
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
      msgs.push({ role: "error", content, timestamp: new Date().toISOString(), loop_name: "root" })
      return withMsgs(state, sessionId, msgs)
    })
  },

  markInterrupted: (sessionId) => {
    set((state) => {
      const msgs = getMsgs(state, sessionId).map((msg) => {
        if (msg.role !== "assistant" || !msg.tool_calls) {
          return msg
        }
        if (!msg.tool_calls.some((tc) => tc.status === "pending")) {
          return msg
        }
        return {
          ...msg,
          tool_calls: msg.tool_calls.map((tc) =>
            tc.status === "pending" ? { ...tc, status: "cancelled" as const } : tc,
          ),
        }
      })

      // Also cancel any running agent loops
      const loops = state.agentLoops[sessionId]
      let updatedLoops = loops
      if (loops) {
        updatedLoops = { ...loops }
        for (const [name, info] of Object.entries(updatedLoops)) {
          if (info.status === "running") {
            updatedLoops[name] = { ...info, status: "cancelled" }
          }
        }
      }

      return {
        ...withMsgs(state, sessionId, msgs),
        agentLoops: { ...state.agentLoops, [sessionId]: updatedLoops },
      }
    })
  },

  markFailed: (sessionId) => {
    set((state) => {
      const msgs = getMsgs(state, sessionId).map((msg) => {
        if (msg.role !== "assistant" || !msg.tool_calls) {
          return msg
        }
        if (!msg.tool_calls.some((tc) => tc.status === "pending")) {
          return msg
        }
        return {
          ...msg,
          tool_calls: msg.tool_calls.map((tc) =>
            tc.status === "pending" ? { ...tc, status: "error" as const } : tc,
          ),
        }
      })

      const loops = state.agentLoops[sessionId]
      let updatedLoops = loops
      if (loops) {
        updatedLoops = { ...loops }
        for (const [name, info] of Object.entries(updatedLoops)) {
          if (info.status === "running") {
            updatedLoops[name] = { ...info, status: "error" }
          }
        }
      }

      return {
        ...withMsgs(state, sessionId, msgs),
        agentLoops: { ...state.agentLoops, [sessionId]: updatedLoops },
      }
    })
  },

  setStreaming: (sessionId, streaming) => {
    set((state) => {
      const result: Partial<ChatState> = {
        isStreaming: { ...state.isStreaming, [sessionId]: streaming },
      }
      if (streaming) {
        result.turnIdx = { ...state.turnIdx, [sessionId]: (state.turnIdx[sessionId] ?? 0) + 1 }
      } else {
        result.streamingText = { ...state.streamingText, [sessionId]: "" }
        result.streamingReasoning = { ...state.streamingReasoning, [sessionId]: "" }
        result.streamingLoopName = { ...state.streamingLoopName, [sessionId]: "root" }
      }
      return result
    })
  },

  setMessages: (sessionId, msgs) => {
    set((state) =>
      withMsgs(
        state,
        sessionId,
        msgs.map((msg) => ({
          ...msg,
          content: normalizeMessageContent(msg.content),
          tool_calls: msg.tool_calls?.map((tc) => normalizeToolCall(tc)),
        })),
      ),
    )
  },

  setAskAnswers: (sessionId, answers) => {
    set((state) => ({
      askAnswers: {
        ...state.askAnswers,
        [sessionId]: answers,
      },
    }))
  },

  addPlanningMarker: (sessionId, kind) => {
    if (kind === "planning_enter" && _getActiveSessionId?.() === sessionId) {
      const ui = useUiStore.getState()
      ui.setActiveRightTab("situation")
      if (ui.rightPanelCollapsed) {
        ui.toggleRightPanel()
      }
    }

    set((state) => {
      const msgs = [...getMsgs(state, sessionId)]
      msgs.push({
        role: "assistant",
        content: "",
        kind,
        loop_name: "root",
        timestamp: new Date().toISOString(),
      })
      return withMsgs(state, sessionId, msgs)
    })
  },

  clearMessages: (sessionId) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.messages
      const { [sessionId]: __, ...restAnswers } = state.askAnswers
      return { messages: rest, askAnswers: restAnswers }
    })
  },

  registerAgentLoop: (sessionId, loopName, info) => {
    set((state) => ({
      agentLoops: {
        ...state.agentLoops,
        [sessionId]: { ...state.agentLoops[sessionId], [loopName]: info },
      },
    }))
  },

  updateAgentLoopStatus: (sessionId, loopName, status) => {
    set((state) => {
      const sessionLoops = state.agentLoops[sessionId]
      if (!sessionLoops?.[loopName]) return {}
      return {
        agentLoops: {
          ...state.agentLoops,
          [sessionId]: { ...sessionLoops, [loopName]: { ...sessionLoops[loopName], status } },
        },
      }
    })
  },

  setAgentLoops: (sessionId, loops) => {
    set((state) => ({
      agentLoops: { ...state.agentLoops, [sessionId]: loops },
    }))
  },
}))

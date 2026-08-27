import { useCallback, useEffect, useRef, useState } from "react"
import { getSocket } from "../api/socket"
import type { ChatMessage, MessageContent } from "../schemas/message"
import { useAnswerCallbackStore } from "../stores/answer-callback-store"
import { useChatStore } from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"

const EMPTY_MESSAGES: ChatMessage[] = []

export function useChat(sessionId: string) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")
  const setAnswerCallback = useAnswerCallbackStore((s) => s.setAnswerCallback)
  const [isStopping, setIsStopping] = useState(false)
  const previousSessionIdRef = useRef(sessionId)

  const send = useCallback(
    (
      msg: MessageContent,
      mode?: string,
      askuserAnswer?: Record<string, unknown>,
      options?: {
        model?: string
        thinkingOverride?: boolean
        reasoningLevel?: string
        kbIds?: number[]
      },
    ): Promise<boolean> => {
      const synthesizedAnswer =
        askuserAnswer ?? buildPendingAskUserAnswer(sessionId, msg)
      return getSocket().send(sessionId, msg, mode, synthesizedAnswer, options)
    },
    [sessionId],
  )

  const append = useCallback(
    (msg: string) => {
      getSocket().append(sessionId, msg)
    },
    [sessionId],
  )

  const stop = useCallback(async () => {
    if (isStopping) return
    setIsStopping(true)
    try {
      await getSocket().stop(sessionId)
    } catch (error) {
      console.error("[chat] stop request failed", error)
    } finally {
      setIsStopping(false)
    }
  }, [isStopping, sessionId])

  useEffect(() => {
    if (previousSessionIdRef.current !== sessionId) {
      previousSessionIdRef.current = sessionId
      setIsStopping(false)
      return
    }
    if (!isStreaming) {
      setIsStopping(false)
    }
  }, [isStreaming, sessionId])

  const answer = useCallback(
    (msg: string, toolCallId: string, answerData: { selections: Record<number, number[]>; custom: Record<number, string>; note?: string }) => {
      send(msg, mode, { tool_call_id: toolCallId, ...answerData })
    },
    [mode, send],
  )

  useEffect(() => {
    setAnswerCallback(sessionId, answer)
    return () => setAnswerCallback(sessionId, undefined)
  }, [answer, sessionId, setAnswerCallback])

  return { messages, isStreaming, isStopping, send, append, stop }
}

export function buildPendingAskUserAnswer(
  sessionId: string,
  message: MessageContent,
): Record<string, unknown> | undefined {
  const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId)
  if (session?.status !== "waiting_for_input") {
    return undefined
  }
  const text = extractMessageText(message)
  if (!text) {
    return undefined
  }
  const turns = useChatStore.getState().turns[sessionId] ?? []
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex]
    if (turn.loop_id === "root" || turn.role !== "assistant") continue
    for (let toolIndex = turn.tool_calls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const toolCall = turn.tool_calls[toolIndex]
      if (toolCall.status !== "awaiting_answer") continue
      if (!toolCall.tool_name.includes("AskUserQuestion")) continue
      return {
        tool_call_id: toolCall.id,
        selections: {},
        custom: { "0": text },
      }
    }
  }
  return undefined
}

function extractMessageText(message: MessageContent): string {
  if (typeof message === "string") {
    return message.trim()
  }
  return message
    .filter((part) => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n")
    .trim()
}

import { useCallback } from "react"
import { getSocket } from "../api/socket"
import type { ChatMessage, MessageContent } from "../schemas/message"
import { useChatStore } from "../stores/chat-store"

const EMPTY_MESSAGES: ChatMessage[] = []

export function useChat(sessionId: string) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const streamingText = useChatStore((s) => s.streamingText[sessionId] ?? "")
  const streamingReasoning = useChatStore((s) => s.streamingReasoning[sessionId] ?? "")
  const streamingLoopName = useChatStore((s) => s.streamingLoopName[sessionId] ?? "root")

  const send = useCallback(
    (msg: MessageContent, mode?: string, askuserAnswer?: Record<string, unknown>) => {
      getSocket().send(sessionId, msg, mode, askuserAnswer)
    },
    [sessionId],
  )

  const stop = useCallback(() => {
    getSocket().stop(sessionId)
  }, [sessionId])

  return { messages, isStreaming, streamingText, streamingReasoning, streamingLoopName, send, stop }
}

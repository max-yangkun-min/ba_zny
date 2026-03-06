import { useCallback } from "react"
import { getSocket } from "../api/socket"
import type { ChatMessage } from "../schemas/message"
import { useChatStore } from "../stores/chat-store"

const EMPTY_MESSAGES: ChatMessage[] = []

export function useChat(sessionId: string) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const streamingText = useChatStore((s) => s.streamingText[sessionId] ?? "")
  const streamingReasoning = useChatStore((s) => s.streamingReasoning[sessionId] ?? "")

  const send = useCallback(
    (msg: string) => {
      getSocket().send(sessionId, msg)
    },
    [sessionId],
  )

  const stop = useCallback(() => {
    getSocket().stop(sessionId)
  }, [sessionId])

  return { messages, isStreaming, streamingText, streamingReasoning, send, stop }
}

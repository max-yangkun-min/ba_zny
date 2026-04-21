import { type MessageContent, useChat, useSessionStore } from "@agent/core"
import { useCallback, useState } from "react"

type SessionMode = "planning" | "executing"

/**
 * LeftPanel 和 FullscreenChatView 共用的发送逻辑 hook。
 *
 * 行为与原 `LeftPanel.handleSend` 完全对齐：
 * - 发送目标 session 的选择规则：targetSessionIdHint → 当前 activeSessionId → 创建新 session
 * - 附件上传 session 的一致性（ensureSessionForUpload）
 * - 在非当前 session 上发送时走 socket.send，而不是 useChat.send
 *
 * 抽出目的（PR3 R3.7）：让三栏和全屏的两个 ChatInput 实例共用同一套发送
 * 业务，避免重复实现。
 */
export function useShipAttackSend() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const storeMode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? null) : null))
  const createSession = useSessionStore((s) => s.createSession)
  const [localMode, setLocalMode] = useState<SessionMode>("executing")
  const mode = storeMode ?? localMode

  const effectiveSessionId = sessionId ?? ""
  const { isStreaming, send, stop } = useChat(effectiveSessionId)
  const [creating, setCreating] = useState(false)

  const toggleMode = useCallback(() => {
    if (sessionId) {
      useSessionStore.getState().togglePlanningMode(sessionId)
    } else {
      setLocalMode((prev) => (prev === "planning" ? "executing" : "planning"))
    }
  }, [sessionId])

  const ensureSessionForUpload = useCallback(
    async (draftText: string) => {
      const existing = useSessionStore.getState().activeSessionId
      if (existing) return existing
      const intent = draftText.trim() || "新对话"
      const created = await createSession(intent)
      useSessionStore.getState().setMode(created, localMode)
      return created
    },
    [createSession, localMode],
  )

  const handleSend = useCallback(
    async (message: MessageContent, targetSessionIdHint?: string) => {
      // Prefer the session id ChatInput just uploaded attachments into.
      let targetId = targetSessionIdHint ?? useSessionStore.getState().activeSessionId ?? null
      if (!targetId) {
        setCreating(true)
        try {
          const text = typeof message === "string" ? message : "新对话"
          targetId = await createSession(text)
          useSessionStore.getState().setMode(targetId, localMode)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          alert(`创建对话失败: ${reason}`)
          setCreating(false)
          return
        } finally {
          setCreating(false)
        }
      }
      if (targetId === sessionId) {
        send(message, mode)
      } else {
        const { getSocket } = await import("@agent/core")
        getSocket().send(targetId, message, mode)
      }
    },
    [sessionId, createSession, send, mode, localMode],
  )

  return {
    sessionId,
    mode,
    toggleMode,
    handleSend,
    ensureSessionForUpload,
    isStreaming: isStreaming || creating,
    stop,
  }
}

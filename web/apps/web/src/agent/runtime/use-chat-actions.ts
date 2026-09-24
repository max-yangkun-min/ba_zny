/**
 * 聊天视图的动作与交互态：发送（等待回答时自动当作作答）、停止（带「停止中」）、等待消息队列命令
 * （冲突提示与进行中的条目）。数据来自会话实例，不再经过全局 socket 单例。
 */
import type { MessageContent, QueueOperationResult } from "@blade-hq/agent-client"
import { useCallback, useEffect, useRef, useState } from "react"
import { useAnswerCallbackStore } from "../stores/answer-callback-store"
import { useSessionMode } from "../stores/session-store"
import { type SessionSendExtras, sendSessionMessage, stopSession } from "./session-actions"
import { getAgentSession, useSessionState } from "./use-agent-session"

export function useChatActions(sessionId: string) {
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const mode = useSessionMode(sessionId)
  const setAnswerCallback = useAnswerCallbackStore((s) => s.setAnswerCallback)
  const [isStopping, setIsStopping] = useState(false)
  const [queueNotice, setQueueNotice] = useState<string | null>(null)
  const [pendingQueueItemId, setPendingQueueItemId] = useState<string | null>(null)
  const previousSessionIdRef = useRef(sessionId)

  const send = useCallback(
    (
      msg: MessageContent,
      targetMode?: string,
      askuserAnswer?: Record<string, unknown>,
      options?: SessionSendExtras,
    ): Promise<boolean> => sendSessionMessage(sessionId, msg, targetMode, askuserAnswer, options),
    [sessionId],
  )

  /**
   * 队列命令的统一入口：冲突时用服务端快照刷新（ack 已带，会话实例已装入；缺失时再拉一次），
   * 并把可展示的原因写进 `queueNotice`。返回是否成功——提交方据此决定要不要保留用户草稿。
   */
  const runQueueCommand = useCallback(
    async (itemId: string | null, command: () => Promise<QueueOperationResult>): Promise<boolean> => {
      setQueueNotice(null)
      setPendingQueueItemId(itemId)
      try {
        const result = await command()
        if (result.conflict) {
          if (!result.snapshot) void getAgentSession(sessionId)?.refreshQueue()
          setQueueNotice(result.message ?? "队列已在服务端更新，请重试")
        } else if (!result.ok) {
          setQueueNotice(result.message ?? "队列操作失败")
        }
        return result.ok
      } finally {
        setPendingQueueItemId(null)
      }
    },
    [sessionId],
  )

  const withQueue = useCallback(
    (itemId: string | null, run: (session: NonNullable<ReturnType<typeof getAgentSession>>) => Promise<QueueOperationResult>) =>
      runQueueCommand(itemId, async () => {
        const session = getAgentSession(sessionId)
        if (!session) return { ok: false, conflict: false, snapshot: null, message: "会话还没有连接好，请稍后重试" }
        return run(session)
      }),
    [runQueueCommand, sessionId],
  )

  const queueMessage = useCallback(
    (content: string) => withQueue(null, (session) => session.queueMessage(content)),
    [withQueue],
  )
  const updateQueuedMessage = useCallback(
    (itemId: string, expectedVersion: number, content: string) =>
      withQueue(itemId, (session) => session.updateQueuedMessage(itemId, expectedVersion, content)),
    [withQueue],
  )
  const reorderQueuedMessages = useCallback(
    (expectedRevision: number, orderedIds: string[]) =>
      withQueue(null, (session) => session.reorderQueuedMessages(expectedRevision, orderedIds)),
    [withQueue],
  )
  const cancelQueuedMessage = useCallback(
    (itemId: string, expectedVersion?: number) =>
      withQueue(itemId, (session) => session.cancelQueuedMessage(itemId, expectedVersion)),
    [withQueue],
  )
  const deliverQueuedMessage = useCallback(
    (itemId: string, expectedVersion: number) =>
      withQueue(itemId, (session) => session.deliverQueuedMessage(itemId, expectedVersion)),
    [withQueue],
  )
  const resumeQueue = useCallback(() => withQueue(null, (session) => session.resumeQueue()), [withQueue])

  const stop = useCallback(async () => {
    if (isStopping) return
    setIsStopping(true)
    try {
      await stopSession(sessionId)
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
      // 提示与进行中条目都属于上一个会话的队列，换会话即失效。
      setQueueNotice(null)
      setPendingQueueItemId(null)
      return
    }
    if (!isStreaming) setIsStopping(false)
  }, [isStreaming, sessionId])

  const answer = useCallback(
    (
      msg: string,
      toolCallId: string,
      answerData: { selections: Record<number, number[]>; custom: Record<number, string>; note?: string },
    ) => {
      void send(msg, mode, { tool_call_id: toolCallId, ...answerData })
    },
    [mode, send],
  )

  useEffect(() => {
    setAnswerCallback(sessionId, answer)
    return () => setAnswerCallback(sessionId, undefined)
  }, [answer, sessionId, setAnswerCallback])

  return {
    isStopping,
    send,
    stop,
    queueNotice,
    pendingQueueItemId,
    queueMessage,
    updateQueuedMessage,
    reorderQueuedMessages,
    cancelQueuedMessage,
    deliverQueuedMessage,
    resumeQueue,
  }
}

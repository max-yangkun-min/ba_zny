/**
 * 聊天面板的动作与交互态：发送（等待回答时自动当作作答）、停止（带「停止中」）、等待消息队列命令
 * （冲突提示与进行中的条目）。全部直接作用在会话实例上。
 */
import type { MessageContent, QueueOperationResult } from "@blade-hq/agent-client/internal"
import { useCallback, useEffect, useRef, useState } from "react"
import { type ChatSendExtras, sendToSession } from "./actions"
import { useSessionHandle, useSessionSource, useSessionState } from "./session-source"

export function useChatActions(sessionId: string) {
  const source = useSessionSource()
  const session = useSessionHandle(sessionId)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const [isStopping, setIsStopping] = useState(false)
  const [queueNotice, setQueueNotice] = useState<string | null>(null)
  const [pendingQueueItemId, setPendingQueueItemId] = useState<string | null>(null)
  const previousSessionIdRef = useRef(sessionId)

  const send = useCallback(
    (
      msg: MessageContent,
      targetMode?: string,
      askuserAnswer?: Record<string, unknown>,
      options?: ChatSendExtras,
    ): Promise<boolean> =>
      // 等会话就绪再发：等待回答时要按最新状态把输入当作作答
      source.whenReady
        ? source.whenReady(sessionId, (ready) => sendToSession(ready, msg, targetMode, askuserAnswer, options))
        : session
          ? sendToSession(session, msg, targetMode, askuserAnswer, options)
          : Promise.resolve(false),
    [session, sessionId, source],
  )

  /**
   * 队列命令的统一入口：冲突时用服务端快照刷新（ack 已带，会话实例已装入；缺失时再拉一次），
   * 并把可展示的原因写进 `queueNotice`。返回是否成功——提交方据此决定要不要保留用户草稿。
   */
  const withQueue = useCallback(
    async (
      itemId: string | null,
      run: (target: NonNullable<typeof session>) => Promise<QueueOperationResult>,
    ): Promise<boolean> => {
      setQueueNotice(null)
      setPendingQueueItemId(itemId)
      try {
        if (!session) {
          setQueueNotice("会话还没有连接好，请稍后重试")
          return false
        }
        const result = await run(session)
        if (result.conflict) {
          if (!result.snapshot) void session.refreshQueue()
          setQueueNotice(result.message ?? "队列已在服务端更新，请重试")
        } else if (!result.ok) {
          setQueueNotice(result.message ?? "队列操作失败")
        }
        return result.ok
      } catch (error) {
        setQueueNotice(error instanceof Error && error.message ? error.message : "队列操作失败")
        return false
      } finally {
        setPendingQueueItemId(null)
      }
    },
    [session],
  )

  const queueMessage = useCallback(
    (content: string) => withQueue(null, (target) => target.queueMessage(content)),
    [withQueue],
  )
  const updateQueuedMessage = useCallback(
    (itemId: string, expectedVersion: number, content: string) =>
      withQueue(itemId, (target) => target.updateQueuedMessage(itemId, expectedVersion, content)),
    [withQueue],
  )
  const reorderQueuedMessages = useCallback(
    (expectedRevision: number, orderedIds: string[]) =>
      withQueue(null, (target) => target.reorderQueuedMessages(expectedRevision, orderedIds)),
    [withQueue],
  )
  const cancelQueuedMessage = useCallback(
    (itemId: string, expectedVersion?: number) =>
      withQueue(itemId, (target) => target.cancelQueuedMessage(itemId, expectedVersion)),
    [withQueue],
  )
  const deliverQueuedMessage = useCallback(
    (itemId: string, expectedVersion: number) =>
      withQueue(itemId, (target) => target.deliverQueuedMessage(itemId, expectedVersion)),
    [withQueue],
  )
  const resumeQueue = useCallback(() => withQueue(null, (target) => target.resumeQueue()), [withQueue])

  const stop = useCallback(async () => {
    if (isStopping || !session) return
    setIsStopping(true)
    try {
      if (source.whenReady) await source.whenReady(sessionId, (ready) => ready.stop())
      else await session.stop()
    } catch (error) {
      console.error("[chat] stop request failed", error)
    } finally {
      setIsStopping(false)
    }
  }, [isStopping, session, sessionId, source])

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

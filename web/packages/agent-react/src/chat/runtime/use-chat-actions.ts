import { captureClientInputTime, type MessageContent, type QueueOperationResult } from "@blade-hq/agent-client/internal"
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
      source.whenReady
        ? source.whenReady(sessionId, (ready) => sendToSession(ready, msg, targetMode, askuserAnswer, options))
        : session
          ? sendToSession(session, msg, targetMode, askuserAnswer, options)
          : Promise.resolve(false),
    [session, sessionId, source],
  )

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
    (content: string) => {
      const captured = captureClientInputTime()
      setQueueNotice(null)
      if (!session) return Promise.resolve(false)
      return session.send(content, { ...captured, queueWhenRunning: true }).then(receipt => {
        if (receipt.status !== "accepted") setQueueNotice(receipt.message ?? "输入未被接收")
        return receipt.status === "accepted"
      }).catch(error => { setQueueNotice(error instanceof Error ? error.message : "输入暂时无法提交"); return false })
    },
    [session],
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

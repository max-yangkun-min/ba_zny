import { useCallback, useEffect, useRef, useState } from "react"
import { EMPTY_SESSION_QUEUE, type QueueOperationResult } from "@blade-hq/agent-client"
import { getSocket } from "../api/socket"
import type { ChatMessage, MessageContent } from "../schemas/message"
import { useAnswerCallbackStore } from "../stores/answer-callback-store"
import { useChatStore } from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"

const EMPTY_MESSAGES: ChatMessage[] = []

export function useChat(sessionId: string) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const queue = useChatStore((s) => s.queues[sessionId] ?? EMPTY_SESSION_QUEUE)
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")
  const setAnswerCallback = useAnswerCallbackStore((s) => s.setAnswerCallback)
  const [isStopping, setIsStopping] = useState(false)
  const [queueNotice, setQueueNotice] = useState<string | null>(null)
  const [pendingQueueItemId, setPendingQueueItemId] = useState<string | null>(null)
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
        /**
         * 声明"会话在跑就把这条消息放进等待队列"。只有渲染了队列面板、能展示等待消息的
         * 宿主才该传：没有面板时排队等于消息凭空消失。默认不传。
         */
        queueWhenRunning?: boolean
      },
    ): Promise<boolean> => {
      const synthesizedAnswer =
        askuserAnswer ?? buildPendingAskUserAnswer(sessionId, msg)
      return getSocket().send(sessionId, msg, mode, synthesizedAnswer, options)
    },
    [sessionId],
  )

  /**
   * 队列命令的统一入口：冲突时用服务端快照刷新（ack 已带，桥接层已装入 store；
   * 缺失时再拉一次），并把可展示的原因写进 `queueNotice`。返回是否成功——
   * 提交方据此决定要不要保留用户草稿。
   */
  const runQueueCommand = useCallback(
    async (
      itemId: string | null,
      command: () => Promise<QueueOperationResult>,
    ): Promise<boolean> => {
      setQueueNotice(null)
      setPendingQueueItemId(itemId)
      try {
        const result = await command()
        if (result.conflict) {
          if (!result.snapshot) void getSocket().queueSnapshot(sessionId)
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

  const queueMessage = useCallback(
    (content: string) => runQueueCommand(null, () => getSocket().queueMessage(sessionId, content)),
    [runQueueCommand, sessionId],
  )

  const updateQueuedMessage = useCallback(
    (itemId: string, expectedVersion: number, content: string) =>
      runQueueCommand(itemId, () =>
        getSocket().updateQueuedMessage(sessionId, itemId, expectedVersion, content),
      ),
    [runQueueCommand, sessionId],
  )

  const reorderQueuedMessages = useCallback(
    (expectedRevision: number, orderedIds: string[]) =>
      runQueueCommand(null, () =>
        getSocket().reorderQueuedMessages(sessionId, expectedRevision, orderedIds),
      ),
    [runQueueCommand, sessionId],
  )

  const cancelQueuedMessage = useCallback(
    (itemId: string, expectedVersion?: number) =>
      runQueueCommand(itemId, () =>
        getSocket().cancelQueuedMessage(sessionId, itemId, expectedVersion),
      ),
    [runQueueCommand, sessionId],
  )

  const deliverQueuedMessage = useCallback(
    (itemId: string, expectedVersion: number) =>
      runQueueCommand(itemId, () =>
        getSocket().deliverQueuedMessage(sessionId, itemId, expectedVersion),
      ),
    [runQueueCommand, sessionId],
  )

  const resumeQueue = useCallback(
    () => runQueueCommand(null, () => getSocket().resumeQueue(sessionId)),
    [runQueueCommand, sessionId],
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
      // 提示与进行中条目都属于上一个会话的队列，换会话即失效。
      setQueueNotice(null)
      setPendingQueueItemId(null)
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

  return {
    messages,
    isStreaming,
    isStopping,
    send,
    stop,
    queue,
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

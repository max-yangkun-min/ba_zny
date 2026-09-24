import { type ChatMessage, getSocket, sessionRegistry } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import type { BoardTask } from "../api/types"
import {
  getLatestSubmitPayload,
  getLatestToolDescription,
  isRunningSessionStatus,
  sessionStatusFromChatEnd,
  type TaskRuntimeSummary,
} from "./board-model"

const NO_SESSION_MESSAGES: Record<string, ChatMessage[]> = {}

/**
 * 读若干任务会话在本页已有实例里的消息（不持有、不发请求）。没有实例的会话没有消息，
 * 卡片退回服务端给的运行描述——与旧实现读全局 chat-store 时一样，只有加载过的会话才有消息。
 * 订阅登记表（实例出现 / 释放）与各实例的状态变化，结果按引用复用，没变化时不触发渲染。
 */
function useHeldSessionMessages(sessionIds: string[]): Record<string, ChatMessage[]> {
  const snapshotRef = useRef<Record<string, ChatMessage[]>>(NO_SESSION_MESSAGES)
  const subscribe = useCallback(
    (listener: () => void) => {
      let offSessions: Array<() => void> = []
      const bindSessions = () => {
        for (const off of offSessions) off()
        offSessions = []
        for (const sessionId of sessionIds) {
          const session = sessionRegistry.get(sessionId)
          if (session) offSessions.push(session.subscribe(listener))
        }
      }
      bindSessions()
      const offRegistry = sessionRegistry.subscribe(() => {
        bindSessions()
        listener()
      })
      return () => {
        offRegistry()
        for (const off of offSessions) off()
      }
    },
    [sessionIds],
  )
  const getSnapshot = useCallback(() => {
    const previous = snapshotRef.current
    const next: Record<string, ChatMessage[]> = {}
    let count = 0
    let changed = false
    for (const sessionId of sessionIds) {
      const messages = sessionRegistry.get(sessionId)?.getState().messages
      if (!messages || messages.length === 0) continue
      next[sessionId] = messages
      count += 1
      if (previous[sessionId] !== messages) changed = true
    }
    if (!changed && count === Object.keys(previous).length) return previous
    snapshotRef.current = count === 0 ? NO_SESSION_MESSAGES : next
    return snapshotRef.current
  }, [sessionIds])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 任务卡片上的运行态：优先用任务接口给的 runtime_*，其次从任务会话的消息里找最近的
 * 工具描述 / submit_result，再退回会话状态。任务会话的意图与状态由会话事件原地写进
 * board-tasks 缓存，卡片标题和运行状态即时刷新。
 */
export function useTaskRuntime(projectId: string, tasks: BoardTask[]) {
  const queryClient = useQueryClient()

  // 任务会话的运行状态：看板任务自带的 session_status，由下方 session:updated / 运行开始 / 运行结束
  // 监听就地改写（旧实现还叠加全量会话列表里的状态，现在不再有全量列表）。
  const sessionStatusById = useMemo(() => {
    const statusMap: Record<string, string> = {}
    for (const task of tasks) {
      if (task.session_id && task.session_status) {
        statusMap[task.session_id] = task.session_status
      }
    }
    return statusMap
  }, [tasks])

  const taskSessionIds = useMemo(
    () =>
      Array.from(
        new Set(
          tasks
            .filter((item) => item.session_id)
            .map((item) => item.session_id as string),
        ),
      ),
    [tasks],
  )
  const chatMessagesBySession = useHeldSessionMessages(taskSessionIds)

  const taskRuntimeByTaskId = useMemo(() => {
    const runtimeMap: Record<number, TaskRuntimeSummary> = {}
    for (const task of tasks) {
      const messages = task.session_id ? (chatMessagesBySession[task.session_id] ?? []) : []
      const description = task.runtime_description || getLatestToolDescription(messages) || ""
      const runtimeState =
        task.runtime_state === "error" ||
        task.runtime_state === "success" ||
        task.runtime_state === "interrupted" ||
        task.runtime_state === "running"
          ? task.runtime_state
          : null
      if (runtimeState) {
        runtimeMap[task.id] = {
          kind: runtimeState,
          text:
            description ||
            (runtimeState === "error"
              ? "执行失败"
              : runtimeState === "interrupted"
                ? "任务已停止"
                : runtimeState === "running"
                  ? "智能体执行中"
                  : "执行完成"),
        }
        continue
      }
      const submitPayload = getLatestSubmitPayload(messages)
      if (submitPayload) {
        runtimeMap[task.id] = {
          kind: submitPayload.errMsg ? "error" : "success",
          text: submitPayload.description || (submitPayload.errMsg ? "执行失败" : "执行完成"),
        }
        continue
      }
      if (
        task.status === "running" &&
        task.session_id &&
        isRunningSessionStatus(sessionStatusById[task.session_id])
      ) {
        runtimeMap[task.id] = { kind: "running", text: description || "智能体执行中" }
      } else if (description) {
        runtimeMap[task.id] = { kind: "idle", text: description }
      }
    }
    return runtimeMap
  }, [chatMessagesBySession, sessionStatusById, tasks])

  useEffect(() => {
    const socket = getSocket()
    for (const sessionId of taskSessionIds) {
      socket.watchSessionStatus(sessionId)
    }
  }, [taskSessionIds])

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    const queryKey = queryKeys.agentBoard.boardTasks(projectId)

    const patchTaskSessionFields = (
      sessionId: string | undefined,
      patch: Pick<BoardTask, "session_intent" | "session_status">,
    ) => {
      if (!sessionId) return
      queryClient.setQueryData<BoardTask[]>(queryKey, (current) => {
        const tasks = current ?? []
        if (!tasks.some((item) => item.session_id === sessionId)) return tasks
        return tasks.map((item) =>
          item.session_id === sessionId ? { ...item, ...patch } : item,
        )
      })
    }

    // 智能体意图和会话状态都有 WS 推送通道（比轮询便宜且及时），
    // 收到后原地写进 board-tasks 缓存，卡片标题和运行状态即时刷新。
    const applySessionUpdate = (event: { session_id?: string; intent?: string; status?: string }) => {
      const patch: Pick<BoardTask, "session_intent" | "session_status"> = {}
      if (typeof event.intent === "string" && event.intent.trim()) {
        patch.session_intent = event.intent.trim()
      }
      if (typeof event.status === "string" && event.status.trim()) {
        patch.session_status = event.status.trim()
      }
      if (Object.keys(patch).length === 0) return
      patchTaskSessionFields(event.session_id, patch)
    }
    const applyChatStart = (event?: { session_id?: string }) => {
      patchTaskSessionFields(event?.session_id, { session_status: "running" })
    }
    const applyChatEnd = (event?: { session_id?: string; status?: string }) => {
      patchTaskSessionFields(event?.session_id, {
        session_status: sessionStatusFromChatEnd(event?.status),
      })
    }

    const offSessionUpdated = socket.onSessionUpdated(applySessionUpdate)
    const offRunStarted = socket.onRunStarted(applyChatStart)
    const offRunEnded = socket.onRunEnded(applyChatEnd)
    return () => {
      offSessionUpdated()
      offRunStarted()
      offRunEnded()
    }
  }, [projectId, queryClient])

  return { sessionStatusById, taskRuntimeByTaskId }
}

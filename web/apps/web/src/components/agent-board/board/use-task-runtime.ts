import { getSocket, useChatStore, useSessionStore } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useMemo } from "react"
import type { BoardTask } from "../api/types"
import {
  getLatestSubmitPayload,
  getLatestToolDescription,
  isRunningSessionStatus,
  sessionStatusFromChatEnd,
  type TaskRuntimeSummary,
} from "./board-model"

/**
 * 任务卡片上的运行态：优先用任务接口给的 runtime_*，其次从任务会话的消息里找最近的
 * 工具描述 / submit_result，再退回会话状态。任务会话的意图与状态由会话事件原地写进
 * board-tasks 缓存，卡片标题和运行状态即时刷新。
 */
export function useTaskRuntime(projectId: string, tasks: BoardTask[]) {
  const queryClient = useQueryClient()
  const storeSessions = useSessionStore((s) => s.sessions)
  const chatMessagesBySession = useChatStore((s) => s.messages)

  const sessionStatusById = useMemo(() => {
    const statusMap: Record<string, string> = {}
    for (const task of tasks) {
      if (task.session_id && task.session_status) {
        statusMap[task.session_id] = task.session_status
      }
    }
    for (const session of storeSessions) {
      statusMap[session.id] = session.status
    }
    return statusMap
  }, [storeSessions, tasks])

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
      socket.attachSession(sessionId)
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
    socket.on("chat:start", applyChatStart)
    socket.on("chat:end", applyChatEnd)
    return () => {
      offSessionUpdated()
      socket.off("chat:start", applyChatStart)
      socket.off("chat:end", applyChatEnd)
    }
  }, [projectId, queryClient])

  return { sessionStatusById, taskRuntimeByTaskId }
}

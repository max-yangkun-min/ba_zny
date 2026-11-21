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
  taskOutcome,
} from "./board-model"

const NO_SESSION_MESSAGES: Record<string, ChatMessage[]> = {}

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

export function useTaskRuntime(projectId: string, tasks: BoardTask[]) {
  const queryClient = useQueryClient()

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
      if (task.runtime_state === "queued") {
        runtimeMap[task.id] = { kind: "idle", text: "等待开始" }
        continue
      }
      if (task.status === "ended" || task.status === "archive") {
        const outcome = taskOutcome(task)
        if (outcome || task.assignee_type === "agent") {
          runtimeMap[task.id] = {
            kind: task.runtime_state === "error" || task.runtime_state === "interrupted" ? task.runtime_state : "idle",
            text: outcome || (task.status === "archive" ? "任务已归档" : "本轮已结束"),
          }
        }
        continue
      }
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

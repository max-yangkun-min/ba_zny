import { getSocket, useConnectionStore } from "@/agent"
import { queryKeys, SOCKET_MAINTAINED } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef } from "react"
import { fetchBoardTasks } from "./api/board-tasks"
import type { BoardTask, BoardTaskChangedEvent } from "./api/types"

export function applyBoardTaskChange(
  tasks: BoardTask[] | undefined,
  event: BoardTaskChangedEvent,
): BoardTask[] | undefined {
  const changed = event.task
  if (!changed) return tasks
  const current = tasks ?? []
  if (event.action === "deleted") return current.filter((task) => task.id !== changed.id)
  const index = current.findIndex((task) => task.id === changed.id)
  if (index === -1) return [...current, changed]
  const next = current.slice()
  next[index] = changed
  return next
}

export function useBoardTasksSubscription(projectId: string) {
  const queryClient = useQueryClient()
  const lastConnectedAt = useConnectionStore((state) => state.lastConnectedAt)
  const connectedAtMountRef = useRef(lastConnectedAt)

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    const projectIdNumber = Number(projectId)
    const queryKey = queryKeys.agentBoard.boardTasks(projectId)
    socket.subscribeAgentBoardProject(projectIdNumber)
    const off = socket.onAgentBoardTaskChanged((event: BoardTaskChangedEvent) => {
      if (event.project_id !== projectIdNumber || !event.task) return
      queryClient.setQueryData<BoardTask[]>(queryKey, (current) => applyBoardTaskChange(current, event))
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTaskSummary })
    })
    return () => {
      off()
      socket.unsubscribeAgentBoardProject(projectIdNumber)
    }
  }, [projectId, queryClient])

  useEffect(() => {
    if (!projectId || lastConnectedAt === connectedAtMountRef.current) return
    connectedAtMountRef.current = lastConnectedAt
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
  }, [lastConnectedAt, projectId, queryClient])
}

/** 运行中的任务进度文案（`runtime_description`）由服务端在列表接口里按会话历史现算，没有推送。 */
export const RUNNING_TASK_REFRESH_MS = 10_000

export function hasRunningBoardTask(tasks: BoardTask[] | undefined): boolean {
  return Boolean(
    tasks?.some(
      (task) =>
        task.status === "running" ||
        task.runtime_state === "running" ||
        task.runtime_state === "queued",
    ),
  )
}

export function useBoardTasks(projectId: string, options: { enabled?: boolean } = {}) {
  const enabled = Boolean(projectId) && (options.enabled ?? true)
  useBoardTasksSubscription(enabled ? projectId : "")
  return useQuery({
    queryKey: queryKeys.agentBoard.boardTasks(projectId),
    queryFn: () => fetchBoardTasks(projectId),
    enabled,
    ...SOCKET_MAINTAINED,
    refetchInterval: (query) =>
      hasRunningBoardTask(query.state.data) ? RUNNING_TASK_REFRESH_MS : false,
  })
}

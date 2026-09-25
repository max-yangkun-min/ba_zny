import { getSocket, useConnectionStore } from "@/agent"
import { queryKeys, SOCKET_MAINTAINED } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef } from "react"
import { fetchBoardTasks } from "./api/board-tasks"
import type { BoardTask, BoardTaskChangedEvent } from "./api/types"

/** 把一条 `agent-board:board-task:changed` 应用到缓存里的任务数组上。 */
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

/**
 * 订阅项目房间，让看板任务缓存由推送维护：`agent-board:board-task:changed` 原地写进缓存；
 * 断线期间收不到推送，重连后补拉一次。同一项目多处挂载时房间订阅由 socket 层引用计数。
 */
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
      // 项目列表的任务计数没有推送：标记过期，回到列表时重拉一次。
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTaskSummary })
    })
    return () => {
      off()
      socket.unsubscribeAgentBoardProject(projectIdNumber)
    }
  }, [projectId, queryClient])

  // 挂载后的每一次重连：断线期间漏掉的变更只能靠补拉拿回来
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

/**
 * 项目看板任务：查询 + 推送维护。项目页、看板面板、我的待办都用它；
 * 项目列表页不用它，读 `board-task-summary` 聚合计数。
 *
 * 任务的增删改由 `board-task:changed` 推送维护；只有「有任务在跑」时才按 10s 刷新，
 * 因为进度文案是服务端读列表时才从会话历史里算出来的，没有对应推送。空闲项目不轮询。
 */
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

import { useAuthStore } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useLocation } from "wouter"
import { startBoardTask, buildTaskChatDraft } from "./api/board-tasks"
import { fetchAgentConfigs, fetchProjectMembers } from "./api/projects"
import type { BoardTask, BoardTaskStatus } from "./api/types"
import { BoardColumns } from "./board/BoardColumns"
import { BoardHeader } from "./board/BoardHeader"
import { BoardList } from "./board/BoardList"
import {
  BOARD_COLUMNS,
  type BoardProject,
  type BoardVariant,
  canCurrentUserStartTask,
  PROGRESS_COLUMNS,
} from "./board/board-model"
import { CompactBoard } from "./board/CompactBoard"
import { TaskDialog } from "./board/TaskDialog"
import { useBoardTaskMutations, useTaskDialog } from "./board/use-task-dialog"
import { useTaskRuntime } from "./board/use-task-runtime"
import { useBoardTasks } from "./use-board-tasks"

export function AgentBoardPanel({
  projectId,
  project,
  variant = "columns",
  initialTaskId = null,
  initialView = "board",
  routeBase,
  surface = "card",
  currentSessionId = null,
  mineOnly = false,
  externalDialogTaskId = null,
  externalCreate = false,
  externalCreateOriginSessionId = null,
  onExternalDialogClose,
  hideViewToggle = false,
  hideHeader = false,
  listChronological = false,
}: {
  projectId: string
  project: BoardProject | null
  variant?: BoardVariant
  initialTaskId?: number | null
  initialView?: "board" | "list"
  hideViewToggle?: boolean
  hideHeader?: boolean
  listChronological?: boolean
  routeBase?: string
  surface?: "card" | "embedded"
  externalDialogTaskId?: number | null
  externalCreate?: boolean
  externalCreateOriginSessionId?: string | null
  onExternalDialogClose?: () => void
  currentSessionId?: string | null
  mineOnly?: boolean
}) {
  const [, navigate] = useLocation()
  const isConversationBoard = Boolean(project?.owner_session_id)
  const [startingTaskId, setStartingTaskId] = useState<number | null>(null)
  const [myTasksOnly, setMyTasksOnly] = useState(false)
  const currentUserId = useAuthStore((s) => s.user?.id)
  const [fullView, setFullView] = useState<"board" | "list">(initialView)
  const [visibleStatuses, setVisibleStatuses] = useState<Set<BoardTaskStatus>>(
    () => new Set(PROGRESS_COLUMNS.map((column) => column.key)),
  )

  const tasksQuery = useBoardTasks(projectId)
  const agentConfigsQuery = useQuery({
    queryKey: queryKeys.agentBoard.agentConfigs(projectId),
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const projectMembersQuery = useQuery({
    queryKey: queryKeys.agentBoard.members(projectId),
    queryFn: () => fetchProjectMembers(projectId),
    enabled: !!projectId,
  })
  const tasks = useMemo(() => tasksQuery.data ?? [], [tasksQuery.data])
  const agentConfigs = useMemo(() => agentConfigsQuery.data ?? [], [agentConfigsQuery.data])
  const projectMembers = useMemo(() => projectMembersQuery.data ?? [], [projectMembersQuery.data])
  const { sessionStatusById, taskRuntimeByTaskId } = useTaskRuntime(projectId, tasks)
  const mutations = useBoardTaskMutations(projectId)
  const dialog = useTaskDialog({
    projectId,
    isConversationBoard,
    tasks,
    agentConfigs,
    projectMembers,
    sessionStatusById,
    taskRuntimeByTaskId,
    mutations,
    currentSessionId,
    initialTaskId,
    routeBase,
    externalDialogTaskId,
    externalCreate,
    externalCreateOriginSessionId,
    onExternalDialogClose,
  })
  const { setActionError } = dialog

  const myPendingCount = useMemo(
    () => tasks.filter((item) => canCurrentUserStartTask(item, currentUserId)).length,
    [tasks, currentUserId],
  )
  const filteredTasks = useMemo(
    () =>
      tasks.filter((item) => {
        if (!visibleStatuses.has(item.status)) return false
        if (myTasksOnly && item.assignee_user_id !== currentUserId) return false
        return true
      }),
    [tasks, visibleStatuses, myTasksOnly, currentUserId],
  )
  const boardColumns = useMemo(
    () =>
      BOARD_COLUMNS.filter((column) => column.statuses.some((status) => visibleStatuses.has(status))).map((column) => ({
        ...column,
        items: filteredTasks
          .filter((item) => column.statuses.includes(item.status))
          .slice()
          .sort((a, b) => {
            const timeDiff = new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
            if (timeDiff !== 0) return timeDiff
            return b.id - a.id
          }),
      })),
    [filteredTasks, visibleStatuses],
  )

  const handleStartTask = useCallback(
    async (task: BoardTask) => {
      if (startingTaskId != null) return
      setStartingTaskId(task.id)
      setActionError("")
      try {
        const { session_id } = await startBoardTask(projectId, task.id)
        const params = new URLSearchParams({
          focus: "start",
          draft: buildTaskChatDraft(task),
        })
        const base = isConversationBoard
          ? `/chat/${session_id}`
          : `/p/${projectId}/chat/${session_id}`
        window.location.href = `${base}?${params.toString()}`
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "发起任务失败")
      } finally {
        setStartingTaskId(null)
      }
    },
    [startingTaskId, projectId, isConversationBoard, setActionError],
  )

  useEffect(() => {
    setFullView(initialView)
  }, [initialView])

  const updateFullView = useCallback(
    (view: "board" | "list") => {
      setFullView(view)
      if (routeBase) {
        navigate(view === "list" ? `${routeBase}?view=list` : routeBase)
      }
    },
    [navigate, routeBase],
  )

  const isRouteTaskDetail = Boolean(initialTaskId)
  const openCreateTodo = () => dialog.openCreateDialog("todo")
  const startTask = (task: BoardTask) => void handleStartTask(task)

  return (
    <div className="contents">
      {externalDialogTaskId != null || externalCreate ? null : isRouteTaskDetail ? (
        !dialog.dialogState ? (
          <div className="grid h-full min-h-0 place-items-center bg-card text-sm text-muted-foreground">
            {tasksQuery.isPending ? "加载任务详情中..." : tasksQuery.isError ? "任务详情加载失败" : "未找到任务"}
          </div>
        ) : null
      ) : variant === "compact" ? (
        <CompactBoard
          projectId={projectId}
          boardColumns={boardColumns}
          taskRuntimeByTaskId={taskRuntimeByTaskId}
          currentSessionId={currentSessionId}
          currentUserId={currentUserId}
          mineOnly={mineOnly}
          isConversationBoard={isConversationBoard}
          startingTaskId={startingTaskId}
          onCreateTask={openCreateTodo}
          onCardClick={dialog.handleCardClick}
          onStartTask={startTask}
        />
      ) : (
        <div
          className={
            surface === "embedded"
              ? "flex h-full min-h-0 flex-col overflow-hidden bg-card"
              : "flex h-[calc(100vh-180px)] min-h-0 flex-col overflow-hidden rounded-[12px] border border-border bg-card"
          }
        >
          {hideHeader ? null : (
            <BoardHeader
              hideViewToggle={hideViewToggle}
              fullView={fullView}
              onFullViewChange={updateFullView}
              filteredCount={filteredTasks.length}
              totalCount={tasks.length}
              myTasksOnly={myTasksOnly}
              onToggleMyTasks={() => setMyTasksOnly((v) => !v)}
              myPendingCount={myPendingCount}
              visibleStatuses={visibleStatuses}
              onVisibleStatusesChange={setVisibleStatuses}
            />
          )}

          {fullView === "list" ? (
            <BoardList
              projectId={projectId}
              boardColumns={boardColumns}
              filteredTasks={filteredTasks}
              listChronological={listChronological}
              taskRuntimeByTaskId={taskRuntimeByTaskId}
              isConversationBoard={isConversationBoard}
              onCardClick={dialog.handleCardClick}
            />
          ) : (
            <BoardColumns
              projectId={projectId}
              tasks={tasks}
              boardColumns={boardColumns}
              taskRuntimeByTaskId={taskRuntimeByTaskId}
              isConversationBoard={isConversationBoard}
              currentUserId={currentUserId}
              startingTaskId={startingTaskId}
              onCreateTask={dialog.openCreateDialog}
              onCardClick={dialog.handleCardClick}
              onStartTask={startTask}
              onMoveTask={(taskId, status) =>
                mutations.updateTaskMutation.mutate({ taskId, payload: { status } })
              }
            />
          )}
        </div>
      )}

      <TaskDialog
        dialog={dialog}
        project={project}
        isConversationBoard={isConversationBoard}
        isRouteTaskDetail={isRouteTaskDetail}
        currentUserId={currentUserId}
      />
    </div>
  )
}

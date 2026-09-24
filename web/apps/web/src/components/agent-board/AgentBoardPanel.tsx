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
  // columns 变体：隐藏内部「看板/列表」切换（外层 tab 已固定视图）。
  hideViewToggle?: boolean
  // columns 变体：隐藏自带的头部条（外层已有 tab 栏时避免双 header）。
  hideHeader?: boolean
  // 列表视图：按创建时间倒序平铺（时间线），而非按状态列分组。
  listChronological?: boolean
  routeBase?: string
  surface?: "card" | "embedded"
  /**
   * External-driven modal dialog: when set, the panel renders ONLY the task
   * detail dialog (modal overlay) for this task and nothing else — used by the
   * task tree to reuse this dialog on node click. Closing calls
   * ``onExternalDialogClose`` so the caller can unmount / clear its state.
   */
  externalDialogTaskId?: number | null
  externalCreate?: boolean
  /**
   * Origin session for a task created through ``externalCreate``. The task tree
   * opens this form from a session node; without the session the new task is
   * filed under the project root instead of the conversation it came from.
   */
  externalCreateOriginSessionId?: string | null
  onExternalDialogClose?: () => void
  /**
   * When set (compact variant), the panel only shows tasks derived from this
   * session (``origin_session_id === currentSessionId``). Multi-user boards
   * can grow large; the right-side panel stays scoped to the active session,
   * while the full picture opens via the header icon.
   */
  currentSessionId?: string | null
  /**
   * Compact variant only: show all tasks assigned to the current user (any
   * status), ignoring session scope. Used by the「指派给我」right-panel tab.
   */
  mineOnly?: boolean
}) {
  const [, navigate] = useLocation()
  // 对话自己的看板只有主人一个成员，只能派给智能体（见 useTaskDialog）。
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
  // 指派人只能从项目成员里选：``/assignable-users`` 列的是同组织全量花名册，
  // 而服务端对非项目成员的指派直接 400——列出来的人必须是真的能指派的人。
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
        // 整页跳转（等于触发一次刷新）：新会话页所有状态都从服务端重新拉，
        // 避免 SPA 导航下 session store / 列表缓存未同步导致的"页面不对、要手动刷新"。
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
      {/* externalCreate / externalDialogTaskId：调用方只要那个弹层，不要看板本体
          （比如聊天输入框「+」菜单里直接建任务）。 */}
      {externalDialogTaskId != null || externalCreate ? null : isRouteTaskDetail ? (
        !dialog.dialogState ? (
          <div className="grid h-full min-h-0 place-items-center bg-card text-sm text-muted-foreground">
            加载任务详情中...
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
      />
    </div>
  )
}

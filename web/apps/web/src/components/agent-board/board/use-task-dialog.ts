import { sessionsApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  addBoardTaskComment,
  createBoardTask,
  fetchBoardTaskEvents,
  updateBoardTask,
} from "../api/board-tasks"
import type {
  AgentConfig,
  BoardAssigneeType,
  BoardTask,
  BoardTaskStatus,
  CreateBoardTaskPayload,
  ProjectMember,
} from "../api/types"
import {
  type AssigneeOption,
  displayAssigneeName,
  extractTurnText,
  getTaskConversationUrl,
  getTaskTextOutputs,
  isRunningSessionStatus,
  type TaskDialogState,
  type TaskRuntimeSummary,
  taskScopeLabel,
} from "./board-model"

/** 看板任务的写操作。拖卡片换列和任务弹窗共用同一组 mutation。 */
export function useBoardTaskMutations(projectId: string) {
  const queryClient = useQueryClient()
  const invalidateTasks = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) }),
    [projectId, queryClient],
  )
  const createTaskMutation = useMutation({
    mutationFn: (payload: CreateBoardTaskPayload) => createBoardTask(projectId, payload),
    onSuccess: invalidateTasks,
  })
  const updateTaskMutation = useMutation({
    mutationFn: ({ taskId, payload }: { taskId: number; payload: Record<string, unknown> }) =>
      updateBoardTask(projectId, taskId, payload),
    onSuccess: invalidateTasks,
  })
  const addCommentMutation = useMutation({
    mutationFn: ({ taskId, message }: { taskId: number; message: string }) =>
      addBoardTaskComment(projectId, taskId, message),
    onSuccess: (_, variables) => {
      invalidateTasks()
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agentBoard.boardTaskEvents(projectId, variables.taskId),
      })
    },
  })
  return { createTaskMutation, updateTaskMutation, addCommentMutation, invalidateTasks }
}

export type BoardTaskMutations = ReturnType<typeof useBoardTaskMutations>

interface UseTaskDialogInput {
  projectId: string
  isConversationBoard: boolean
  tasks: BoardTask[]
  agentConfigs: AgentConfig[]
  projectMembers: ProjectMember[]
  sessionStatusById: Record<string, string>
  taskRuntimeByTaskId: Record<number, TaskRuntimeSummary>
  mutations: BoardTaskMutations
  currentSessionId: string | null
  initialTaskId: number | null
  routeBase?: string
  externalDialogTaskId: number | null
  externalCreate: boolean
  externalCreateOriginSessionId: string | null
  onExternalDialogClose?: () => void
}

/** 任务详情 / 新建弹窗的全部状态与动作：表单、负责人、评论、确认完成、深链与外部驱动打开。 */
export function useTaskDialog({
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
}: UseTaskDialogInput) {
  const [, navigate] = useLocation()
  const { createTaskMutation, updateTaskMutation, addCommentMutation, invalidateTasks } = mutations
  const [dialogState, setDialogState] = useState<TaskDialogState | null>(null)
  const [titleInput, setTitleInput] = useState("")
  const [descriptionInput, setDescriptionInput] = useState("")
  // 对话自己的看板只有主人一个成员，服务端直接拒绝指派给人（400）。这里不能还
  // 摆着一套走不通的成员选择——默认就是智能体，成员那一组也不列出来。
  const defaultAssigneeType: BoardAssigneeType = isConversationBoard ? "agent" : "user"
  const [assigneeType, setAssigneeType] = useState<BoardAssigneeType>(defaultAssigneeType)
  const [selectedHuman, setSelectedHuman] = useState("")
  const [selectedAgentId, setSelectedAgentId] = useState<number | "">("")
  const [statusInput, setStatusInput] = useState<BoardTaskStatus>("todo")
  const [assigneeMenuOpen, setAssigneeMenuOpen] = useState(false)
  const [actionError, setActionError] = useState("")
  const [titleError, setTitleError] = useState(false)
  const [assigneeError, setAssigneeError] = useState(false)
  const [commentInput, setCommentInput] = useState("")

  const activeTask = dialogState?.task ?? null
  const activeTaskCurrent = activeTask ? (tasks.find((task) => task.id === activeTask.id) ?? activeTask) : null
  const activeTaskSessionId = activeTaskCurrent?.session_id ?? null
  const taskReportQuery = useQuery({
    queryKey: queryKeys.agentBoard.boardTaskReport(projectId, activeTaskSessionId),
    queryFn: async () => {
      if (!activeTaskSessionId) return ""
      const turns = await sessionsApi.getSessionTurns(activeTaskSessionId)
      const lastAssistantTurn = [...turns]
        .reverse()
        .find((turn) => turn.role === "assistant" && turn.status === "completed")
      return lastAssistantTurn ? extractTurnText(lastAssistantTurn.blocks) : ""
    },
    enabled: !!projectId && !!activeTaskSessionId,
  })
  const taskEventsQuery = useQuery({
    queryKey: queryKeys.agentBoard.boardTaskEvents(projectId, activeTask?.id),
    queryFn: async () => {
      if (!activeTask) return []
      return fetchBoardTaskEvents(projectId, activeTask.id)
    },
    enabled: !!projectId && !!activeTask,
  })
  const activeTaskEvents = taskEventsQuery.data ?? []
  const activeTaskReport = taskReportQuery.data ?? ""
  const activeTaskCompletionEvent = [...activeTaskEvents].reverse().find((event) => event.kind === "submit_result")
  const activeTaskReportText =
    activeTaskReport || activeTaskCompletionEvent?.description || activeTaskCurrent?.runtime_description || ""
  const activeTaskTextOutputs = getTaskTextOutputs(activeTaskCurrent)
  const activeUserEvents = activeTaskEvents.filter((event) => event.actor === "user" || event.kind === "user_comment")
  const activeProcessEvents = activeTaskEvents.filter((event) => event.actor !== "user" && event.kind !== "user_comment")

  const assigneeOptions = useMemo<AssigneeOption[]>(
    () => [
      ...projectMembers.map((item) => ({
        id: `user:${item.user_id}`,
        name: item.username,
        label: item.display_name?.trim() || item.username,
        type: "user" as const,
        userId: item.user_id,
      })),
      ...agentConfigs.map((item) => ({
        id: `agent:${item.id}`,
        name: displayAssigneeName(item.alias, isConversationBoard),
        type: "agent" as const,
        agentConfigId: item.id,
      })),
    ],
    [agentConfigs, projectMembers, isConversationBoard],
  )
  const selectedAssigneeOption = useMemo(() => {
    if (assigneeType === "agent" && typeof selectedAgentId === "number") {
      return assigneeOptions.find((item) => item.type === "agent" && item.agentConfigId === selectedAgentId) ?? null
    }
    return assigneeOptions.find((item) => item.type === "user" && item.name === selectedHuman) ?? null
  }, [assigneeOptions, assigneeType, selectedAgentId, selectedHuman])

  const resetDialogForm = useCallback(() => {
    setTitleInput("")
    setDescriptionInput("")
    setAssigneeType(defaultAssigneeType)
    setSelectedHuman("")
    setSelectedAgentId(
      isConversationBoard
        ? (assigneeOptions.find((item) => item.type === "agent")?.agentConfigId ?? "")
        : "",
    )
    setStatusInput("todo")
    setAssigneeMenuOpen(false)
    setActionError("")
    setTitleError(false)
    setAssigneeError(false)
    setCommentInput("")
  }, [assigneeOptions, defaultAssigneeType, isConversationBoard])

  const openCreateDialog = useCallback(
    (lane: BoardTaskStatus) => {
      resetDialogForm()
      setStatusInput(lane)
      setDialogState({ mode: "create", lane, task: null })
    },
    [resetDialogForm],
  )

  const hydrateEditForm = useCallback((task: BoardTask) => {
    setTitleInput(task.title)
    setDescriptionInput(task.description ?? "")
    setAssigneeType(task.assignee_type)
    setSelectedHuman(task.assignee_type === "user" ? task.assignee_name || "" : "")
    setSelectedAgentId(task.assignee_type === "agent" && task.agent_config_id ? task.agent_config_id : "")
    setStatusInput(task.status)
    setAssigneeMenuOpen(false)
    setActionError("")
    setCommentInput("")
    setDialogState({ mode: "edit", lane: task.status, task })
  }, [])

  const honoredInitialTaskRef = useRef<number | null>(null)

  useEffect(() => {
    if (!initialTaskId || tasks.length === 0) {
      // 只有 URL 驱动（有 routeBase）时才由 URL 决定关闭；否则弹层归点击管，
      // 在这里强制关会把刚点开的卡片立刻关掉。
      if (routeBase && !initialTaskId && dialogState?.mode === "edit") {
        setDialogState(null)
      }
      return
    }
    const task = tasks.find((item) => item.id === initialTaskId)
    if (!task) return
    if (dialogState?.mode === "edit" && dialogState.task?.id === task.id) return
    if (!routeBase) {
      // 无 routeBase 时这个卡片号是深链接给的一次性意图：认一次就够，否则用户
      // 关掉弹层会被立刻重新打开。
      if (honoredInitialTaskRef.current === initialTaskId) return
      honoredInitialTaskRef.current = initialTaskId
    }
    hydrateEditForm(task)
  }, [dialogState, hydrateEditForm, initialTaskId, tasks, routeBase])

  const handleCardClick = useCallback((task: BoardTask) => {
    if (routeBase) {
      navigate(`${routeBase}/${task.id}`)
      return
    }
    hydrateEditForm(task)
  }, [hydrateEditForm, navigate, routeBase])

  // 外部驱动的 modal 弹层：任务树点任务节点时打开该任务详情弹层（复用同一套 UI）。
  useEffect(() => {
    if (externalDialogTaskId == null || tasks.length === 0) return
    const task = tasks.find((item) => item.id === externalDialogTaskId)
    if (!task) return
    if (dialogState?.mode === "edit" && dialogState.task?.id === task.id) return
    hydrateEditForm(task)
  }, [externalDialogTaskId, tasks, dialogState, hydrateEditForm])
  useEffect(() => {
    if (!externalCreate || dialogState) return
    // 等花名册到位再开表单。容器的默认负责人来自它自己的 default 配置，配置还没
    // 到就开，selectedAgentId 会存成空字符串，而弹层已经开着不会再 reset，用户
    // 只能自己去下拉里选那个唯一选项才能提交。
    if (isConversationBoard && assigneeOptions.every((item) => item.type !== "agent")) return
    openCreateDialog("todo")
  }, [assigneeOptions, externalCreate, dialogState, isConversationBoard, openCreateDialog])

  const closeTaskDetail = useCallback(() => {
    setDialogState(null)
    if (onExternalDialogClose) {
      onExternalDialogClose()
      return
    }
    if (routeBase) {
      navigate(routeBase)
    }
  }, [navigate, routeBase, onExternalDialogClose])

  // 「卡片后台对话」是要跳到那个会话去看的，弹层留在原地会把刚切过去的对话整个
  // 盖住，用户以为点了没反应。跳转交给 Link，这里只负责让弹层退场；不能直接用
  // closeTaskDetail，它在任务详情路由下会先跳回看板，多压一格历史。
  const dismissDialogForConversation = useCallback(() => {
    setDialogState(null)
    onExternalDialogClose?.()
  }, [onExternalDialogClose])

  const handleAddComment = useCallback(async () => {
    const task = dialogState?.task
    const message = commentInput.trim()
    if (!task || !message) return
    setActionError("")
    try {
      await addCommentMutation.mutateAsync({ taskId: task.id, message })
      setCommentInput("")
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "追加评论失败")
    }
  }, [addCommentMutation, commentInput, dialogState])

  const handleAcceptTask = useCallback(async () => {
    if (!activeTaskCurrent || activeTaskCurrent.assignee_type !== "agent" || activeTaskCurrent.status !== "review") {
      return
    }
    setActionError("")
    try {
      await updateTaskMutation.mutateAsync({
        taskId: activeTaskCurrent.id,
        payload: { status: "done" },
      })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "确认任务完成失败")
    }
  }, [activeTaskCurrent, updateTaskMutation])

  const handleSubmit = useCallback(async () => {
    const trimmedTitle = titleInput.trim()
    if (!trimmedTitle) {
      setActionError("请输入任务标题")
      setTitleError(true)
      return
    }
    setTitleError(false)
    if (assigneeType === "user" && !selectedHuman.trim()) {
      setActionError("请选择负责人")
      setAssigneeError(true)
      return
    }
    if (assigneeType === "agent" && typeof selectedAgentId !== "number") {
      setActionError("请选择负责人")
      setAssigneeError(true)
      return
    }
    setAssigneeError(false)
    setActionError("")

    if (dialogState?.mode === "create") {
      await createTaskMutation.mutateAsync({
        title: trimmedTitle,
        description: descriptionInput.trim(),
        assignee_type: assigneeType,
        assignee_name:
          assigneeType === "user"
            ? selectedHuman
            : (agentConfigs.find((item) => item.id === selectedAgentId)?.alias ?? ""),
        // 用户名可能重名或改名，结构化 id 才是服务端认的那把钥匙。
        assignee_user_id: assigneeType === "user" ? (selectedAssigneeOption?.userId ?? null) : null,
        origin_session_id: externalCreate ? externalCreateOriginSessionId : currentSessionId,
        agent_config_id: assigneeType === "agent" && typeof selectedAgentId === "number" ? selectedAgentId : null,
      })
      closeTaskDetail()
      invalidateTasks()
      return
    }

    const task = dialogState?.task
    if (!task) return
    await updateTaskMutation.mutateAsync({
      taskId: task.id,
      payload: {
        title: trimmedTitle,
        description: descriptionInput.trim(),
        // 编辑态状态只读、由智能体推进：用实时状态回写，避免编辑标题/描述时
        // 用打开时捕获的旧 statusInput 把任务悄悄退回原泳道。改派给人仍重置为 todo。
        status: assigneeType === "user" ? "todo" : (activeTaskCurrent?.status ?? statusInput),
        assignee_type: assigneeType,
        assignee_name:
          assigneeType === "user"
            ? selectedHuman
            : (agentConfigs.find((item) => item.id === selectedAgentId)?.alias ?? ""),
        assignee_user_id: assigneeType === "user" ? (selectedAssigneeOption?.userId ?? null) : null,
        agent_config_id: assigneeType === "agent" && typeof selectedAgentId === "number" ? selectedAgentId : null,
        clear_agent_config_id: assigneeType === "user",
      },
    })
    closeTaskDetail()
    invalidateTasks()
  }, [
    activeTaskCurrent,
    agentConfigs,
    assigneeType,
    createTaskMutation,
    closeTaskDetail,
    currentSessionId,
    dialogState,
    externalCreate,
    externalCreateOriginSessionId,
    invalidateTasks,
    selectedAgentId,
    selectedAssigneeOption,
    descriptionInput,
    selectedHuman,
    statusInput,
    titleInput,
    updateTaskMutation,
  ])

  const selectHumanAssignee = useCallback((option: AssigneeOption) => {
    setAssigneeType("user")
    setSelectedHuman(option.name)
    setAssigneeError(false)
    setSelectedAgentId("")
    setStatusInput("todo")
    setAssigneeMenuOpen(false)
  }, [])

  const selectAgentAssignee = useCallback((option: AssigneeOption) => {
    setAssigneeType("agent")
    setAssigneeError(false)
    setSelectedHuman("")
    setSelectedAgentId(option.agentConfigId ?? "")
    setAssigneeMenuOpen(false)
  }, [])

  const activeTaskConversationUrl = activeTaskCurrent
    ? getTaskConversationUrl(activeTaskCurrent, projectId, isConversationBoard)
    : null
  const activeTaskIsRunning = activeTaskCurrent?.session_id
    ? isRunningSessionStatus(sessionStatusById[activeTaskCurrent.session_id])
    : false
  const isSubmitting = createTaskMutation.isPending || updateTaskMutation.isPending || addCommentMutation.isPending
  const activeRuntime = activeTaskCurrent ? taskRuntimeByTaskId[activeTaskCurrent.id] : null
  const activeScopeLabel = activeTaskCurrent ? taskScopeLabel(activeTaskCurrent) : ""
  const activeAssigneeName = assigneeType === "user"
    ? (selectedAssigneeOption?.label || selectedHuman || "未分配")
    : displayAssigneeName(
        selectedAssigneeOption?.name || activeTaskCurrent?.assignee_name || "default",
        isConversationBoard,
      )
  const activeStatus: BoardTaskStatus = assigneeType === "user" ? "todo" : statusInput
  const activeAgentTaskLocked =
    dialogState?.mode === "edit" &&
    activeTaskCurrent?.assignee_type === "agent" &&
    (activeTaskCurrent.status === "todo" || activeTaskCurrent.status === "running")
  // 详情只读展示用任务的实时状态（智能体可能在后台推进），而非打开时捕获的 statusInput。
  const displayStatus = activeTaskCurrent?.status ?? activeStatus

  return {
    dialogState,
    titleInput,
    setTitleInput,
    descriptionInput,
    setDescriptionInput,
    assigneeType,
    assigneeMenuOpen,
    setAssigneeMenuOpen,
    actionError,
    setActionError,
    titleError,
    setTitleError,
    assigneeError,
    commentInput,
    setCommentInput,
    assigneeOptions,
    activeTaskCurrent,
    activeTaskEvents,
    activeTaskCompletionEvent,
    activeTaskReportText,
    activeTaskTextOutputs,
    activeUserEvents,
    activeProcessEvents,
    activeTaskConversationUrl,
    activeTaskIsRunning,
    isSubmitting,
    activeRuntime,
    activeScopeLabel,
    activeAssigneeName,
    activeStatus,
    activeAgentTaskLocked,
    displayStatus,
    isCommentPending: addCommentMutation.isPending,
    isUpdatePending: updateTaskMutation.isPending,
    openCreateDialog,
    handleCardClick,
    closeTaskDetail,
    dismissDialogForConversation,
    handleAddComment,
    handleAcceptTask,
    handleSubmit,
    selectHumanAssignee,
    selectAgentAssignee,
  }
}

export type TaskDialogController = ReturnType<typeof useTaskDialog>

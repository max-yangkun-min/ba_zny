import { sessionsApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  addBoardTaskComment,
  cleanUpBoardTask,
  createBoardTask,
  fetchBoardTaskEvents,
  reworkBoardTask,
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
  taskChanges,
  taskOutcome,
  taskScopeLabel,
} from "./board-model"

export function useBoardTaskMutations(projectId: string) {
  const queryClient = useQueryClient()
  const invalidateTasks = useCallback(
    async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTaskSummary }),
      ])
    },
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
  const reworkMutation = useMutation({
    mutationFn: ({ taskId, message }: { taskId: number; message: string }) =>
      reworkBoardTask(projectId, taskId, message),
    onSuccess: (_, { taskId }) => Promise.all([
      invalidateTasks(),
      queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTaskEvents(projectId, taskId) }),
    ]),
  })
  const cleanupMutation = useMutation({
    mutationFn: ({ taskId, action }: { taskId: number; action: "cleanup" | "delete" }) =>
      cleanUpBoardTask(projectId, taskId, action),
    onSettled: invalidateTasks,
  })
  return { createTaskMutation, updateTaskMutation, addCommentMutation, reworkMutation, cleanupMutation, invalidateTasks }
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
  const { createTaskMutation, updateTaskMutation, addCommentMutation, reworkMutation, cleanupMutation, invalidateTasks } = mutations
  const [dialogState, setDialogState] = useState<TaskDialogState | null>(null)
  const [titleInput, setTitleInput] = useState("")
  const [descriptionInput, setDescriptionInput] = useState("")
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
  const changes = useMemo(() => taskChanges(activeTaskCurrent), [activeTaskCurrent])
  const outcome = activeTaskCurrent ? taskOutcome(activeTaskCurrent) : ""
  const activeTaskSessionId = activeTaskCurrent?.session_id ?? null
  const awaitingExecution = activeTaskCurrent?.status === "running" || activeTaskCurrent?.runtime_state === "queued"
  const canRework = activeTaskCurrent?.assignee_type === "agent" && !awaitingExecution &&
    activeTaskCurrent.status === "ended" && !!activeTaskSessionId && activeTaskCurrent.history_available !== false
  const taskReportQuery = useQuery({
    queryKey: queryKeys.agentBoard.boardTaskReport(projectId, activeTaskSessionId),
    queryFn: async () => {
      if (!activeTaskSessionId) return ""
      let before: string | undefined
      do {
        const page = await sessionsApi.getSessionTurnsPage(activeTaskSessionId, { before })
        const turn = [...page.turns].reverse().find((item) => item.role === "assistant" && item.status === "completed")
        if (turn) return extractTurnText(turn.blocks)
        before = page.nextBefore ?? undefined
      } while (before !== undefined)
      return ""
    },
    enabled: !!projectId && !!activeTaskSessionId && !outcome &&
      activeTaskCurrent?.history_available !== false && !awaitingExecution,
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
  const activeTaskCompletionEvent = [...activeTaskEvents].reverse().find(
    (event) => ["run_succeeded", "run_failed", "interrupted", "stopped", "submit_result"].includes(event.kind),
  )
  const activeTaskReportText =
    awaitingExecution ? "" :
      outcome || activeTaskReport || activeTaskCompletionEvent?.description || ""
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
      if (routeBase && !initialTaskId && dialogState?.mode === "edit") {
        setDialogState(null)
      }
      return
    }
    const task = tasks.find((item) => item.id === initialTaskId)
    if (!task) return
    if (dialogState?.mode === "edit" && dialogState.task?.id === task.id) return
    if (!routeBase) {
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

  useEffect(() => {
    if (externalDialogTaskId == null || tasks.length === 0) return
    const task = tasks.find((item) => item.id === externalDialogTaskId)
    if (!task) return
    if (dialogState?.mode === "edit" && dialogState.task?.id === task.id) return
    hydrateEditForm(task)
  }, [externalDialogTaskId, tasks, dialogState, hydrateEditForm])
  useEffect(() => {
    if (!externalCreate || dialogState) return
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

  const handleRework = async () => {
    const message = commentInput.trim()
    if (!activeTaskCurrent || !canRework || !message) return
    setActionError("")
    try {
      await reworkMutation.mutateAsync({ taskId: activeTaskCurrent.id, message })
      setCommentInput("")
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "继续追问失败")
    }
  }

  const handleArchive = async () => {
    if (!activeTaskCurrent || activeTaskCurrent.status !== "ended") return
    setActionError("")
    try {
      await updateTaskMutation.mutateAsync({ taskId: activeTaskCurrent.id, payload: { status: "archive" } })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "归档失败")
    }
  }

  const handleCleanup = async (action: "cleanup" | "delete") => {
    if (!activeTaskCurrent) return
    setActionError("")
    try {
      const result = await cleanupMutation.mutateAsync({ taskId: activeTaskCurrent.id, action })
      if (result.deleted) {
        closeTaskDetail()
      } else if (!result.removed) {
        setActionError(result.workspace_path
          ? `工作目录已保留在 ${result.workspace_path}。请检查改动后再清理。`
          : "操作未完成，请刷新任务后重试")
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "操作失败，请重试")
    }
  }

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
  const activeTaskIsRunning = activeTaskCurrent?.status === "running" && (activeTaskCurrent.session_id
    ? isRunningSessionStatus(sessionStatusById[activeTaskCurrent.session_id])
    : false)
  const isSubmitting = createTaskMutation.isPending || updateTaskMutation.isPending ||
    addCommentMutation.isPending || reworkMutation.isPending || cleanupMutation.isPending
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
    isReworkPending: reworkMutation.isPending,
    canRework,
    changes,
    openCreateDialog,
    handleCardClick,
    closeTaskDetail,
    dismissDialogForConversation,
    handleAddComment,
    handleRework,
    handleArchive,
    handleCleanup,
    handleSubmit,
    selectHumanAssignee,
    selectAgentAssignee,
  }
}

export type TaskDialogController = ReturnType<typeof useTaskDialog>

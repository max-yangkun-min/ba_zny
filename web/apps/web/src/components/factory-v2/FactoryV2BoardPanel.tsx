import { getSocket, sessionsApi, useSessionStore } from "@blade-hq/agent-kit/react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowUpRight, Bot, ChevronDown, Loader2, Plus, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

const API = "/api/factory-v2"

type ProgressLaneKey = "unassigned" | "not_started" | "in_progress" | "in_review" | "done"
type AssigneeType = "user" | "agent"

interface FactoryV2ProjectBoardProject {
  id: number
  name: string
  description: string
  dir_path: string
  gitea_repo: string
}

interface FactoryV2AgentConfig {
  id: number
  project_id: number
  agent_key: string
  alias: string
  solution_id: string
  biz_role_id: string
  sort_order: number
  created_at: string
  updated_at: string
}

interface FactoryV2ProjectSession {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
}

interface FactoryV2BoardTask {
  id: number
  project_id: number
  title: string
  description: string
  status: ProgressLaneKey
  assignee_type: AssigneeType
  assignee_name: string
  agent_config_id: number | null
  session_id: string | null
  solution_id: string | null
  biz_role_id: string | null
  created_at: string
  updated_at: string
}

interface AssigneeOption {
  id: string
  name: string
  type: AssigneeType
  agentConfigId?: number
}

const PROGRESS_COLUMNS: Array<{ key: ProgressLaneKey; title: string }> = [
  { key: "unassigned", title: "待分配" },
  { key: "not_started", title: "待开始" },
  { key: "in_progress", title: "运行中" },
  { key: "in_review", title: "审核中" },
  { key: "done", title: "完成" },
]

function buildSyncedTaskTitle(rawLabel: string, intent: string): string {
  const placeholderMatch = rawLabel.match(/^给.+智能体的任务\s*(\d+)$/)
  if (placeholderMatch) {
    return `${placeholderMatch[1]}.${intent}`
  }
  return `${rawLabel} / ${intent}`
}

function extractTurnText(blocks: Array<{ type: string; content: unknown }>): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => {
      if (typeof block.content === "string") return block.content
      return ""
    })
    .join("\n")
    .trim()
}

function canAutoStartAgentTask(task: Pick<FactoryV2BoardTask, "assignee_type" | "session_id" | "agent_config_id" | "status">) {
  return (
    task.assignee_type === "agent" &&
    !task.session_id &&
    !!task.agent_config_id &&
    (task.status === "unassigned" || task.status === "not_started")
  )
}

const PROGRESS_COLUMN_BG_CLASS: Record<ProgressLaneKey, string> = {
  unassigned: "bg-[hsl(var(--card))]",
  not_started: "bg-[hsl(var(--card))]",
  in_progress: "bg-orange-50/45",
  in_review: "bg-emerald-50/40",
  done: "bg-sky-50/45",
}

const PROGRESS_STATUS_LABEL: Record<ProgressLaneKey, string> = {
  unassigned: "待分配",
  not_started: "待开始",
  in_progress: "运行中",
  in_review: "审核中",
  done: "完成",
}

const HUMAN_ASSIGNEES = ["刘扬", "赵学智", "王攀峰", "颜丙政", "汪从武", "周启新", "牛泽瀚", "郑宇", "张通", "朱里", "马鑫"]

const ASSIGNEE_COLOR_MAP: Record<string, [string, string]> = {
  刘扬: ["#7A5A3D", "#A88A68"],
  赵学智: ["#F76B1C", "#FAD961"],
  颜丙政: ["#EE4266", "#FFD3A5"],
  汪从武: ["#E63946", "#F39AC6"],
  张通: ["#3B82F6", "#22C55E"],
  需求分析智能体: ["#0EA5E9", "#3B82F6"],
  UI设计智能体: ["#8B5CF6", "#4F46E5"],
  代码开发智能体: ["#14B8A6", "#0D9488"],
}

async function fetchAgentConfigs(projectId: string): Promise<FactoryV2AgentConfig[]> {
  const resp = await fetch(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchProjectSessions(projectId: string): Promise<FactoryV2ProjectSession[]> {
  const resp = await fetch(`${API}/projects/${projectId}/sessions`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchBoardTasks(projectId: string): Promise<FactoryV2BoardTask[]> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}

async function createBoardTask(
  projectId: string,
  payload: {
    title: string
    description: string
    status: ProgressLaneKey
    assignee_type: AssigneeType
    assignee_name: string
    agent_config_id?: number | null
  },
): Promise<FactoryV2BoardTask> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

async function updateBoardTask(
  projectId: string,
  taskId: number,
  payload: Record<string, unknown>,
): Promise<FactoryV2BoardTask> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

async function registerProjectSession(
  projectId: string,
  payload: {
    session_id: string
    session_type: string
    label: string
    solution_id: string
    biz_role_id: string
  },
) {
  const resp = await fetch(`${API}/projects/${projectId}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to register session")
  return resp.json()
}

function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
}

function buildProjectContext(project: FactoryV2ProjectBoardProject | null) {
  const name = normalizeText(project?.name)
  const description = normalizeText(project?.description)
  const dirPath = normalizeText(project?.dir_path)
  const repo = normalizeText(project?.gitea_repo)
  return [
    `项目名称：${name}`,
    `项目描述：${description}`,
    `项目所有路径：${dirPath}。你需要先切换到 ${dirPath} 并将它作为工作空间开启工作。`,
    ...(repo ? [`项目对应仓库：${repo}。你需要工作区路径下 .git，如果里面没有对应仓库，git clone 仓库到项目路径中。`] : []),
  ]
    .filter(Boolean)
    .join("\n")
}

function buildTaskPrompt(
  project: FactoryV2ProjectBoardProject | null,
  taskTitle: string,
  taskDescription?: string | null,
) {
  const description = normalizeText(taskDescription)
  return [
    buildProjectContext(project),
    `任务标题：${taskTitle}`,
    ...(description ? [`任务描述：${description}`] : []),
    "执行要求：不要问任何问题先完成任务，疑问保留到完成任务之后。",
  ]
    .filter(Boolean)
    .join("\n\n")
}

function getAssigneeInitial(name: string) {
  const compact = name.replace(/\s+/g, "")
  if (!compact) return "?"
  if (/[\u4e00-\u9fa5]/u.test(compact)) return compact.slice(0, 1)
  return compact.slice(0, 1).toUpperCase()
}

function getAssigneeColors(name: string, type: AssigneeType) {
  return ASSIGNEE_COLOR_MAP[name] ?? (type === "user" ? ["#60A5FA", "#22D3EE"] : ["#6366F1", "#A78BFA"])
}

function AssigneeAvatar({ name, type }: { name: string; type: AssigneeType }) {
  const [start, end] = getAssigneeColors(name, type)
  return (
    <span className="relative inline-flex h-6 w-6 items-center justify-center" title={name}>
      <span
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-medium text-white shadow-sm"
        style={{ background: `linear-gradient(135deg, ${start} 0%, ${end} 100%)`, color: "#fff" }}
      >
        {getAssigneeInitial(name)}
      </span>
      {type === "agent" ? (
        <span className="absolute -left-1 -top-1 inline-flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
          <Bot size={9} />
        </span>
      ) : null}
    </span>
  )
}

function getSessionUrl(task: FactoryV2BoardTask) {
  if (!task.session_id) return null
  return task.solution_id ? `/sol/${task.solution_id}/sess/${task.session_id}` : `/chat/${task.session_id}`
}

interface TaskDialogState {
  mode: "create" | "edit"
  lane: ProgressLaneKey
  task: FactoryV2BoardTask | null
}

export function FactoryV2BoardPanel({
  projectId,
  project,
}: {
  projectId: string
  project: FactoryV2ProjectBoardProject | null
}) {
  const queryClient = useQueryClient()
  const registerCreatedSession = useSessionStore((s) => s.registerCreatedSession)
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const [dialogState, setDialogState] = useState<TaskDialogState | null>(null)
  const [titleInput, setTitleInput] = useState("")
  const [descriptionInput, setDescriptionInput] = useState("")
  const [assigneeType, setAssigneeType] = useState<AssigneeType>("user")
  const [selectedHuman, setSelectedHuman] = useState(HUMAN_ASSIGNEES[0])
  const [selectedAgentId, setSelectedAgentId] = useState<number | "">("")
  const [statusInput, setStatusInput] = useState<ProgressLaneKey>("unassigned")
  const [assigneeMenuOpen, setAssigneeMenuOpen] = useState(false)
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [actionError, setActionError] = useState("")
  const [startingTaskId, setStartingTaskId] = useState<number | null>(null)
  const syncingTaskIdsRef = useRef<Set<number>>(new Set())
  const syncingReviewTaskIdsRef = useRef<Set<number>>(new Set())

  const tasksQuery = useQuery({
    queryKey: ["factory-v2", "board-tasks", projectId],
    queryFn: () => fetchBoardTasks(projectId),
    enabled: !!projectId,
  })
  const agentConfigsQuery = useQuery({
    queryKey: ["factory-v2", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const projectSessionsQuery = useQuery({
    queryKey: ["factory-v2", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })

  const tasks = tasksQuery.data ?? []
  const agentConfigs = agentConfigsQuery.data ?? []
  const projectSessions = projectSessionsQuery.data ?? []
  const taskSessionIds = useMemo(
    () => [...new Set(tasks.map((task) => task.session_id).filter((sessionId): sessionId is string => !!sessionId))],
    [tasks],
  )
  const agentConfigById = useMemo(
    () => Object.fromEntries(agentConfigs.map((item) => [item.id, item])),
    [agentConfigs],
  )
  const taskReportsQuery = useQuery({
    queryKey: ["factory-v2", "board-task-reports", projectId, taskSessionIds.join(",")],
    queryFn: async () => {
      const rows = await Promise.all(
        taskSessionIds.map(async (sessionId) => {
          const turns = await sessionsApi.getSessionTurns(sessionId)
          const lastAssistantTurn = [...turns]
            .reverse()
            .find((turn) => turn.role === "assistant" && turn.status === "completed")
          return [sessionId, lastAssistantTurn ? extractTurnText(lastAssistantTurn.blocks) : ""] as const
        }),
      )
      return Object.fromEntries(rows)
    },
    enabled: !!projectId && taskSessionIds.length > 0,
    refetchInterval: 5000,
  })
  const taskReports = taskReportsQuery.data ?? {}
  const assigneeOptions = useMemo<AssigneeOption[]>(
    () => [
      ...HUMAN_ASSIGNEES.map((name) => ({ id: `user:${name}`, name, type: "user" as const })),
      ...agentConfigs.map((item) => ({
        id: `agent:${item.id}`,
        name: item.alias,
        type: "agent" as const,
        agentConfigId: item.id,
      })),
    ],
    [agentConfigs],
  )
  const selectedAssigneeOption = useMemo(() => {
    if (assigneeType === "agent" && typeof selectedAgentId === "number") {
      return assigneeOptions.find((item) => item.type === "agent" && item.agentConfigId === selectedAgentId) ?? null
    }
    return assigneeOptions.find((item) => item.type === "user" && item.name === selectedHuman) ?? null
  }, [assigneeOptions, assigneeType, selectedAgentId, selectedHuman])

  const boardColumns = useMemo(
    () =>
      PROGRESS_COLUMNS.map((column) => ({
        ...column,
        items: tasks
          .filter((item) => item.status === column.key)
          .slice()
          .sort((a, b) => {
            const timeDiff = new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
            if (timeDiff !== 0) return timeDiff
            return b.id - a.id
          }),
      })),
    [tasks],
  )

  const createTaskMutation = useMutation({
    mutationFn: (payload: {
      title: string
      description: string
      status: ProgressLaneKey
      assignee_type: AssigneeType
      assignee_name: string
      agent_config_id?: number | null
    }) => createBoardTask(projectId, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
    },
  })

  const updateTaskMutation = useMutation({
    mutationFn: ({ taskId, payload }: { taskId: number; payload: Record<string, unknown> }) =>
      updateBoardTask(projectId, taskId, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
    },
  })

  useEffect(() => {
    const candidates = tasks
      .map((task) => {
        if (!task.session_id) return null
        const factorySession = projectSessions.find((item) => item.session_id === task.session_id)
        const storeSession = allStoreSessions.find((item) => item.id === task.session_id)
        const rawLabel = normalizeText(factorySession?.label)
        const intent = normalizeText(storeSession?.intent)
        if (!rawLabel || !intent || rawLabel === intent) return null
        const combinedTitle = buildSyncedTaskTitle(rawLabel, intent)
        if (task.title === combinedTitle) return null
        if (syncingTaskIdsRef.current.has(task.id)) return null
        return { taskId: task.id, combinedTitle }
      })
      .filter((item): item is { taskId: number; combinedTitle: string } => item !== null)

    if (candidates.length === 0) return

    let cancelled = false
    const run = async () => {
      for (const item of candidates) {
        syncingTaskIdsRef.current.add(item.taskId)
        try {
          await updateBoardTask(projectId, item.taskId, { title: item.combinedTitle })
        } catch {
          // ignore background sync failure
        } finally {
          syncingTaskIdsRef.current.delete(item.taskId)
        }
      }
      if (!cancelled) {
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [allStoreSessions, projectId, projectSessions, queryClient, tasks])

  useEffect(() => {
    const candidates = tasks
      .filter((task) => task.session_id && task.status !== "in_review" && task.status !== "done")
      .map((task) => {
        const storeSession = allStoreSessions.find((item) => item.id === task.session_id)
        if (!storeSession || storeSession.status !== "completed") return null
        if (syncingReviewTaskIdsRef.current.has(task.id)) return null
        return task.id
      })
      .filter((taskId): taskId is number => taskId !== null)

    if (candidates.length === 0) return

    let cancelled = false
    const run = async () => {
      for (const taskId of candidates) {
        syncingReviewTaskIdsRef.current.add(taskId)
        try {
          await updateBoardTask(projectId, taskId, { status: "in_review" })
        } catch {
          // ignore background sync failure
        } finally {
          syncingReviewTaskIdsRef.current.delete(taskId)
        }
      }
      if (!cancelled) {
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [allStoreSessions, projectId, queryClient, tasks])

  const resetDialogForm = useCallback(() => {
    setTitleInput("")
    setDescriptionInput("")
    setAssigneeType("user")
    setSelectedHuman(HUMAN_ASSIGNEES[0])
    setSelectedAgentId("")
    setStatusInput("unassigned")
    setAssigneeMenuOpen(false)
    setStatusMenuOpen(false)
    setActionError("")
  }, [])

  const openCreateDialog = useCallback(
    (lane: ProgressLaneKey) => {
      resetDialogForm()
      setStatusInput(lane)
      setDialogState({ mode: "create", lane, task: null })
    },
    [resetDialogForm],
  )

  const hydrateEditForm = useCallback(
    (task: FactoryV2BoardTask) => {
      setTitleInput(task.title)
      setDescriptionInput(task.description ?? "")
      setAssigneeType(task.assignee_type)
      setSelectedHuman(task.assignee_type === "user" ? task.assignee_name || HUMAN_ASSIGNEES[0] : HUMAN_ASSIGNEES[0])
      setSelectedAgentId(task.assignee_type === "agent" && task.agent_config_id ? task.agent_config_id : "")
      setStatusInput(task.status)
      setAssigneeMenuOpen(false)
      setStatusMenuOpen(false)
      setActionError("")
      setDialogState({ mode: "edit", lane: task.status, task })
    },
    [],
  )

  const ensureTaskSession = useCallback(
    async (task: FactoryV2BoardTask) => {
      if (!canAutoStartAgentTask(task)) {
        return task
      }

      const agentConfigId = task.agent_config_id
      if (agentConfigId == null) {
        return task
      }
      const agentConfig = agentConfigById[agentConfigId]
      if (!agentConfig) {
        throw new Error("当前任务未配置可用智能体")
      }

      setStartingTaskId(task.id)
      try {
        const created = await sessionsApi.createSessionWithRequest({
          intent: task.title,
          solution_id: agentConfig.solution_id || undefined,
          biz_role_id: agentConfig.biz_role_id || null,
          is_persistent: true,
        })
        const now = new Date().toISOString()
        registerCreatedSession({
          id: created.session_id,
          intent: task.title,
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: agentConfig.solution_id || null,
          biz_role_id: agentConfig.biz_role_id || null,
          is_persistent: true,
        })
        await registerProjectSession(projectId, {
          session_id: created.session_id,
          session_type: agentConfig.agent_key,
          label: task.title,
          solution_id: agentConfig.solution_id || "",
          biz_role_id: agentConfig.biz_role_id || "",
        })
        const updated = await updateBoardTask(projectId, task.id, {
          session_id: created.session_id,
          solution_id: agentConfig.solution_id || null,
          biz_role_id: agentConfig.biz_role_id || null,
          status: "in_progress",
        })
        getSocket().send(
          created.session_id,
          buildTaskPrompt(project, task.title, task.description),
        )
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "board-tasks", projectId] })
        void queryClient.invalidateQueries({ queryKey: ["factory-v2", "sessions", projectId] })
        return updated
      } finally {
        setStartingTaskId(null)
      }
    },
    [agentConfigById, project, projectId, queryClient, registerCreatedSession],
  )

  const handleCardClick = useCallback((task: FactoryV2BoardTask) => {
    hydrateEditForm(task)
  }, [hydrateEditForm])

  const handleSubmit = useCallback(async () => {
    const trimmedTitle = titleInput.trim()
    if (!trimmedTitle) {
      setActionError("请输入任务标题")
      return
    }
    setActionError("")

    if (dialogState?.mode === "create") {
      const createdTask = await createTaskMutation.mutateAsync({
        title: trimmedTitle,
        description: descriptionInput.trim(),
        status: assigneeType === "user" ? "unassigned" : statusInput,
        assignee_type: assigneeType,
        assignee_name:
          assigneeType === "user"
            ? selectedHuman
            : (agentConfigs.find((item) => item.id === selectedAgentId)?.alias ?? ""),
        agent_config_id: assigneeType === "agent" && typeof selectedAgentId === "number" ? selectedAgentId : null,
      })
      setDialogState(null)
      if (canAutoStartAgentTask(createdTask)) {
        void ensureTaskSession(createdTask).catch((error) => {
          window.alert(error instanceof Error ? error.message : "启动任务失败")
        })
      }
      return
    }

    const task = dialogState?.task
    if (!task) return
    const updatedTask = await updateTaskMutation.mutateAsync({
      taskId: task.id,
      payload: {
        title: trimmedTitle,
        description: descriptionInput.trim(),
        status: assigneeType === "user" ? "unassigned" : statusInput,
        assignee_type: assigneeType,
        assignee_name:
          assigneeType === "user"
            ? selectedHuman
            : (agentConfigs.find((item) => item.id === selectedAgentId)?.alias ?? ""),
        agent_config_id: assigneeType === "agent" && typeof selectedAgentId === "number" ? selectedAgentId : null,
        clear_agent_config_id: assigneeType === "user",
      },
    })
    setDialogState(null)
    if (canAutoStartAgentTask(updatedTask)) {
      void ensureTaskSession(updatedTask).catch((error) => {
        window.alert(error instanceof Error ? error.message : "启动任务失败")
      })
    }
  }, [
    agentConfigs,
    assigneeType,
    createTaskMutation,
    dialogState,
    ensureTaskSession,
    selectedAgentId,
    descriptionInput,
    selectedHuman,
    statusInput,
    titleInput,
    updateTaskMutation,
  ])

  const activeTask = dialogState?.task
  const activeTaskSessionUrl = activeTask ? getSessionUrl(activeTask) : null
  const activeTaskReport = activeTask?.session_id ? taskReports[activeTask.session_id] ?? "" : ""
  const isSubmitting = createTaskMutation.isPending || updateTaskMutation.isPending
  const canMarkDone = dialogState?.mode === "edit" && activeTask?.status === "in_review"
  const availableStatusOptions = PROGRESS_COLUMNS.filter((item) => item.key !== "done" || canMarkDone)

  return (
    <>
      <div className="h-[calc(100vh-180px)] overflow-x-auto overflow-y-hidden">
        <div className="grid h-full min-w-[1200px] grid-cols-5 gap-3">
          {boardColumns.map((column) => (
            <section
              key={column.key}
              className={`flex h-full min-w-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] p-3 ${PROGRESS_COLUMN_BG_CLASS[column.key]}`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <strong className="text-[13px]">{column.title}</strong>
                  <span className="text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                    {column.items.length}
                  </span>
                </div>
                <button
                  type="button"
                  className="grid h-7 w-7 place-items-center rounded-full border border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] transition hover:bg-[hsl(var(--primary))]/20"
                  onClick={() => openCreateDialog(column.key)}
                  title="创建任务"
                >
                  <Plus size={14} />
                </button>
              </div>
              <div className="mt-3 grid min-h-0 flex-1 auto-rows-max gap-2.5 overflow-y-auto pr-1">
                {column.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="group w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3 text-left text-xs transition hover:bg-[hsl(var(--muted)/0.55)]"
                    onClick={() => void handleCardClick(item)}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <strong className="line-clamp-2 text-[13px]">{item.title}</strong>
                      <span className="rounded-sm bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                        {PROGRESS_STATUS_LABEL[item.status]}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center gap-1.5">
                      <AssigneeAvatar name={item.assignee_name || "未"} type={item.assignee_type} />
                      <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                        {item.assignee_name || "未分配"}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="truncate text-[10px] text-[hsl(var(--muted-foreground)/0.7)]">
                        {item.session_id || (item.assignee_type === "agent" ? "智能体任务准备中" : "待人工处理")}
                      </span>
                      {item.session_id ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded border border-[hsl(var(--border))] px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                          onClick={(event) => {
                            event.stopPropagation()
                            const url = getSessionUrl(item)
                            if (url) window.open(url, "_blank", "noopener,noreferrer")
                          }}
                        >
                          <ArrowUpRight size={12} />
                          <span>进入会话</span>
                        </button>
                      ) : startingTaskId === item.id ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                          <Loader2 size={12} className="animate-spin" />
                          <span>启动中</span>
                        </span>
                      ) : (
                        <span />
                      )}
                    </div>
                  </button>
                ))}
                {column.items.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
                    暂无任务
                  </div>
                ) : null}
              </div>
            </section>
          ))}
        </div>
      </div>

      {dialogState ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
          <div className="flex h-[min(820px,calc(100vh-48px))] w-full max-w-5xl flex-col overflow-hidden rounded-[18px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[0_24px_80px_rgba(0,0,0,0.18)]">
            <div className="flex items-center justify-between px-8 pb-3 pt-7">
              <div className="flex items-center gap-3 text-xs">
                <span className="text-[hsl(var(--muted-foreground))]">
                  {normalizeText(project?.name) || "当前项目"}
                </span>
                <span className="text-[hsl(var(--muted-foreground))]">›</span>
                <span className="font-semibold text-[hsl(var(--foreground))]">
                  {dialogState.mode === "create" ? "手动创建" : "编辑任务"}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  className="grid h-9 w-9 place-items-center rounded-full text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  onClick={() => setDialogState(null)}
                >
                  <X size={20} />
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-8 pb-5">
              <input
                value={titleInput}
                onChange={(event) => setTitleInput(event.target.value)}
                placeholder="任务标题"
                className="w-full border-0 bg-transparent px-0 py-1 text-[36px] font-semibold tracking-[-0.03em] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
              <textarea
                value={descriptionInput}
                onChange={(event) => setDescriptionInput(event.target.value)}
                placeholder="添加描述..."
                className="mt-3 min-h-[220px] w-full resize-none border-0 bg-transparent px-0 py-0 text-[14px] text-[hsl(var(--muted-foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
              {activeTaskReport ? (
                <div className="mt-6 rounded-xl border border-emerald-200/80 bg-emerald-50/80 p-4">
                  <div className="text-[12px] font-semibold text-emerald-700">智能体汇报</div>
                  <div className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap text-[13px] leading-6 text-emerald-950/85">
                    {activeTaskReport}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-3 border-t border-[hsl(var(--border))] px-6 py-3.5">
              <Popover open={statusMenuOpen} onOpenChange={setStatusMenuOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    disabled={assigneeType === "user"}
                    className="inline-flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-1.5 text-xs text-[hsl(var(--foreground))] transition hover:bg-[hsl(var(--muted))] disabled:cursor-not-allowed disabled:text-[hsl(var(--muted-foreground))]"
                  >
                    <span className="text-[hsl(var(--muted-foreground))]">进度状态</span>
                    <span>{PROGRESS_STATUS_LABEL[assigneeType === "user" ? "unassigned" : statusInput]}</span>
                    <ChevronDown size={16} className="text-[hsl(var(--muted-foreground))]" />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-52 p-1">
                  {availableStatusOptions.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className="flex w-full items-center justify-between rounded px-3 py-2 text-left text-sm hover:bg-[hsl(var(--muted))]"
                      onClick={() => {
                        setStatusInput(item.key)
                        setStatusMenuOpen(false)
                      }}
                    >
                      <span>{item.title}</span>
                      {statusInput === item.key ? <span className="text-xs text-[hsl(var(--muted-foreground))]">当前</span> : null}
                    </button>
                  ))}
                </PopoverContent>
              </Popover>

              <Popover open={assigneeMenuOpen} onOpenChange={setAssigneeMenuOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3.5 py-1.5 text-xs text-[hsl(var(--foreground))] transition hover:bg-[hsl(var(--muted))]"
                  >
                    <span className="text-[hsl(var(--muted-foreground))]">分配给</span>
                    {selectedAssigneeOption ? (
                      <>
                        <AssigneeAvatar name={selectedAssigneeOption.name} type={selectedAssigneeOption.type} />
                        <span>{selectedAssigneeOption.name}</span>
                      </>
                    ) : (
                      <span>请选择</span>
                    )}
                    <ChevronDown size={16} className="text-[hsl(var(--muted-foreground))]" />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="max-h-[320px] w-64 overflow-y-auto p-1">
                  <div className="px-2 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">成员</div>
                  {assigneeOptions
                    .filter((item) => item.type === "user")
                    .map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--muted))]"
                        onClick={() => {
                          setAssigneeType("user")
                          setSelectedHuman(option.name)
                          setSelectedAgentId("")
                          setStatusInput("unassigned")
                          setAssigneeMenuOpen(false)
                        }}
                      >
                        <AssigneeAvatar name={option.name} type={option.type} />
                        <span>{option.name}</span>
                      </button>
                    ))}
                  <div className="mt-1 px-2 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">智能体</div>
                  {assigneeOptions
                    .filter((item) => item.type === "agent")
                    .map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--muted))]"
                        onClick={() => {
                          setAssigneeType("agent")
                          setSelectedHuman(HUMAN_ASSIGNEES[0])
                          setSelectedAgentId(option.agentConfigId ?? "")
                          if (statusInput === "unassigned") setStatusInput("not_started")
                          setAssigneeMenuOpen(false)
                        }}
                      >
                        <AssigneeAvatar name={option.name} type={option.type} />
                        <span>{option.name}</span>
                      </button>
                    ))}
                </PopoverContent>
              </Popover>

              <div className="text-sm text-[hsl(var(--muted-foreground))]">
                {assigneeType === "user" ? "分配给人后，任务会自动进入待分配。" : "分配给智能体后立刻开始任务。"}
              </div>
            </div>

              {actionError ? (
              <div className="px-6 pb-2 pt-1 text-xs text-red-500">{actionError}</div>
            ) : null}

            <div className="flex items-center justify-between border-t border-[hsl(var(--border))] px-6 py-4">
              {activeTaskSessionUrl ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => {
                    window.open(activeTaskSessionUrl, "_blank", "noopener,noreferrer")
                  }}
                >
                  <ArrowUpRight size={12} />
                  <span>查看任务</span>
                </button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => setDialogState(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-lg bg-[hsl(var(--primary))] px-3 py-2 text-xs font-semibold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={isSubmitting || (assigneeType === "agent" && selectedAgentId === "")}
                  onClick={() => void handleSubmit()}
                >
                  {isSubmitting ? <Loader2 size={12} className="animate-spin" /> : null}
                  <span>保存</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}

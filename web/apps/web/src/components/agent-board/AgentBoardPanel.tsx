import { MarkdownContent, getSocket, sessionsApi, useChatStore, useSessionStore } from "@blade-hq/agent-kit/react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Archive,
  ArrowUpRight,
  Bot,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Kanban,
  List,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  X,
} from "lucide-react"
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation } from "wouter"

const API = "/api/agent-board"

type ProgressLaneKey = "todo" | "running" | "review" | "done" | "archive"
type AssigneeType = "user" | "agent"
type BoardVariant = "columns" | "compact"

interface AgentBoardProjectBoardProject {
  id: number
  name: string
  description: string
  dir_path: string
  gitea_repo: string
}

interface AgentBoardAgentConfig {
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

interface AgentBoardProjectSession {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
}

interface AgentBoardBoardTask {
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
  session_status?: string
  runtime_description?: string
  runtime_state?: "running" | "success" | "error" | string
  runtime_err_msg?: string
  runtime_pr_url?: string
  created_at: string
  updated_at: string
}

interface AgentBoardBoardTaskChangedEvent {
  project_id?: number
  action?: "created" | "updated" | "deleted"
  task?: AgentBoardBoardTask
}


interface TaskRuntimeSummary {
  kind: "idle" | "running" | "success" | "error"
  text: string
}

interface AgentBoardTaskEvent {
  id: number
  project_id: number
  task_id: number
  session_id: string
  source_id: string
  kind: string
  description: string
  err_msg: string
  actor: "agent" | "user" | string
  created_at: string
}


interface AssigneeOption {
  id: string
  name: string
  type: AssigneeType
  agentConfigId?: number
}

const PROGRESS_COLUMNS: Array<{ key: ProgressLaneKey; title: string }> = [
  { key: "todo", title: "待办" },
  { key: "running", title: "进行中" },
  { key: "review", title: "待确认" },
  { key: "done", title: "已完成" },
  { key: "archive", title: "已归档" },
]

const BOARD_COLUMNS: Array<{
  key: ProgressLaneKey
  title: string
  createStatus?: ProgressLaneKey
  statuses: ProgressLaneKey[]
}> = [
  { key: "todo", title: "待办", createStatus: "todo", statuses: ["todo"] },
  { key: "running", title: "进行中", createStatus: "running", statuses: ["running"] },
  { key: "review", title: "待确认", createStatus: "review", statuses: ["review"] },
  { key: "done", title: "已完成", createStatus: "done", statuses: ["done"] },
  { key: "archive", title: "已归档", statuses: ["archive"] },
]

function buildSyncedTaskTitle(rawLabel: string, intent: string): string {
  const placeholderMatch = rawLabel.match(/^给.+智能体的任务\s*(\d+)$/)
  if (placeholderMatch) {
    return `${placeholderMatch[1]}.${intent}`
  }
  return `${rawLabel} / ${intent}`
}

function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
}

function getProjectDisplayName(project: AgentBoardProjectBoardProject | null) {
  const rawName = normalizeText(project?.name)
  if (!rawName) return "当前项目"
  const head = rawName.split(/[：:]/)[0]?.trim() || rawName
  const cleaned = head
    .replace(/[-_]?UI[-_]?\d+/i, "")
    .replace(/[：:\-_\s]+$/g, "")
    .trim()
  return cleaned || head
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

const PROGRESS_COLUMN_BG_CLASS: Record<string, string> = {
  todo: "bg-[hsl(var(--card))]",
  running: "bg-orange-50/55 dark:bg-orange-950/20",
  review: "bg-[hsl(var(--card))]",
  done: "bg-[hsl(var(--card))]",
  archive: "bg-slate-50/60 dark:bg-slate-900/30",
}

const PROGRESS_STATUS_LABEL: Record<ProgressLaneKey, string> = {
  todo: "待办",
  running: "进行中",
  review: "待确认",
  done: "已完成",
  archive: "已归档",
}

const PROGRESS_STATUS_DISPLAY: Record<ProgressLaneKey, string> = {
  todo: "待办",
  running: "进行中",
  review: "待确认",
  done: "已完成",
  archive: "已归档",
}

function displayAssigneeName(name: string): string {
  if (name === "default") return "开发智能体"
  if (name === "默认智能体") return "开发智能体"
  return name
}

function displayTaskText(text: string) {
  if (!text) return text
  return text
    .replace(/本任务用于验证默认智能体配置已映射到\s+app-dev\/default。?/g, "本任务用于验证应用功能是否符合需求。")
    .replace(/读取看板技能文档/g, "读取项目任务说明")
    .replace(/克隆\s*Gitea\s*仓库/g, "准备代码仓库")
    .replace(/克隆仓库到子目录/g, "准备项目目录")
    .replace(/当前 Gitea repo:/g, "代码仓库：")
    .replace(/Gitea\s*PR/g, "变更记录")
    .replace(/Gitea/g, "代码仓库")
    .replace(/\bPR\b/g, "变更")
    .replace(/代码仓库\s+仓库/g, "代码仓库")
    .replace(/创建\s+变更记录/g, "提交变更记录")
    .replace(/通过\s+变更\s+交付/g, "通过变更交付")
    .replace(/填写\s+变更\s+链接/g, "关联变更记录")
    .replace(/\breview\b/g, "待确认")
    .replace(/\btodo\b/g, "待办")
    .replace(/\brunning\b/g, "进行中")
    .replace(/\bdone\b/g, "已完成")
    .replace(/\bapp-dev\/default\b/g, "默认开发智能体")
}

function EmptyTaskGuidance({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className={`rounded-lg border border-dashed border-violet-200 bg-violet-50/55 px-4 text-left text-[13px] leading-6 text-violet-950/80 dark:border-violet-800 dark:bg-violet-950/20 dark:text-violet-100/80 ${
        compact ? "py-7" : "py-5"
      }`}
    >
      <div className="text-[15px] font-semibold text-violet-950 dark:text-violet-100">当前没有看板任务</div>
      <div className="mt-2">
        可以在对话里告诉智能体进行看板开发，智能体会根据项目需求拆分任务并在这里跟踪进度。
      </div>
      <div className="mt-3 rounded-md border border-violet-200/80 bg-white/70 px-3 py-2.5 text-[13px] font-medium leading-6 text-violet-800 dark:border-violet-800/70 dark:bg-violet-950/30 dark:text-violet-200">
        示例：请根据当前项目需求进行看板开发，先拆分任务，再安排智能体并行实现、修复问题并提交变更。
      </div>
    </div>
  )
}

function EmptyBoardGuidance() {
  return (
    <div className="pointer-events-none absolute inset-x-6 top-16 z-10">
      <div className="mx-auto max-w-3xl rounded-xl border border-violet-200 bg-white/92 px-6 py-5 text-left shadow-[0_18px_50px_rgba(79,70,229,0.12)] backdrop-blur dark:border-violet-800 dark:bg-violet-950/80">
        <div className="text-base font-semibold text-violet-950 dark:text-violet-100">当前没有看板任务</div>
        <p className="mt-2 text-sm leading-6 text-violet-950/75 dark:text-violet-100/75">
          可以在对话里告诉智能体进行看板开发，智能体会根据项目需求拆分任务并在这里跟踪进度。
        </p>
        <div className="mt-4 rounded-lg border border-violet-200/80 bg-violet-50/70 px-4 py-3 text-sm font-medium leading-6 text-violet-800 dark:border-violet-800/70 dark:bg-violet-950/50 dark:text-violet-200">
          示例：请根据当前项目需求进行看板开发，先拆分任务，再安排智能体并行实现、修复问题并提交变更。
        </div>
      </div>
    </div>
  )
}

function EmptyColumnPlaceholder() {
  return (
    <div className="rounded-lg border border-dashed border-[hsl(var(--border))] px-3 py-5 text-center text-xs text-[hsl(var(--muted-foreground))]/65">
      无任务
    </div>
  )
}

const PROGRESS_STATUS_PILL_CLASS: Record<string, string> = {
  todo: "bg-violet-50 text-violet-700 ring-1 ring-violet-200 dark:bg-violet-950 dark:text-violet-400 dark:ring-violet-800",
  running: "bg-orange-50 text-orange-700 ring-1 ring-orange-200 dark:bg-orange-950 dark:text-orange-400 dark:ring-orange-800",
  review: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-400 dark:ring-emerald-800",
  done: "bg-blue-50 text-blue-700 ring-1 ring-blue-200 dark:bg-blue-950 dark:text-blue-400 dark:ring-blue-800",
  archive: "bg-slate-100 text-slate-700 ring-1 ring-slate-200 dark:bg-slate-700 dark:text-slate-100 dark:ring-slate-300",
}

const ARCHIVE_STATUS_PILL_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in oklab, hsl(var(--foreground)) 12%, hsl(var(--card)))",
  boxShadow: "0 0 0 1px color-mix(in oklab, hsl(var(--foreground)) 48%, transparent)",
  color: "hsl(var(--foreground))",
}

function getProgressStatusPillStyle(status: ProgressLaneKey): CSSProperties | undefined {
  return status === "archive" ? ARCHIVE_STATUS_PILL_STYLE : undefined
}

const CARD_BORDER_CLASS: Record<ProgressLaneKey, string> = {
  todo: "border-violet-200 bg-violet-50/35 dark:border-violet-800 dark:bg-violet-950/20",
  running: "border-orange-200 shadow-[0_8px_22px_-18px_rgba(234,88,12,0.75)] dark:border-orange-800",
  review: "border-emerald-200 dark:border-emerald-800",
  done: "border-blue-200 dark:border-blue-800",
  archive: "border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400",
}

const ASSIGNEE_COLOR_MAP: Record<string, [string, string]> = {
  需求分析智能体: ["#0EA5E9", "#3B82F6"],
  UI设计智能体: ["#8B5CF6", "#4F46E5"],
  代码开发智能体: ["#14B8A6", "#0D9488"],
}

async function fetchAgentConfigs(projectId: string): Promise<AgentBoardAgentConfig[]> {
  const resp = await fetch(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchProjectSessions(projectId: string): Promise<AgentBoardProjectSession[]> {
  const resp = await fetch(`${API}/projects/${projectId}/sessions`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchBoardTasks(projectId: string): Promise<AgentBoardBoardTask[]> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchTaskEvents(projectId: string, taskId: number): Promise<AgentBoardTaskEvent[]> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks/${taskId}/events`)
  if (!resp.ok) return []
  return resp.json()
}


function parseRecord(value: string | null | undefined): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function getStringField(data: Record<string, unknown> | null, key: string): string {
  const value = data?.[key]
  return typeof value === "string" ? value.trim() : ""
}

function getSubmitPayload(toolCall: { arguments?: string; result?: unknown }) {
  const resultText = typeof toolCall.result === "string" ? toolCall.result : null
  const parsedResult = parseRecord(resultText)
  const parsedArgs = parseRecord(toolCall.arguments)
  const source = parsedResult ?? parsedArgs
  if (!source) return null
  return {
    description: getStringField(source, "description"),
    errMsg: getStringField(source, "err_msg") || getStringField(source, "error"),
  }
}

function getLatestToolDescription(
  messages: ReturnType<typeof useChatStore.getState>["messages"][string],
) {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const toolCalls = messages[messageIndex].tool_calls ?? []
    for (let toolIndex = toolCalls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const args = parseRecord(toolCalls[toolIndex].arguments)
      const description = getStringField(args, "description")
      if (description) return description
    }
  }
  return ""
}

function getLatestSubmitPayload(
  messages: ReturnType<typeof useChatStore.getState>["messages"][string],
) {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const toolCalls = messages[messageIndex].tool_calls ?? []
    for (let toolIndex = toolCalls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const toolCall = toolCalls[toolIndex]
      if (toolCall.name === "submit_result" || toolCall.name === "headless:submit_result") {
        const payload = getSubmitPayload(toolCall)
        if (payload) return payload
      }
    }
  }
  return null
}

function isRunningSessionStatus(status: string | undefined) {
  return status === "running" || status === "streaming"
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
): Promise<AgentBoardBoardTask> {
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
): Promise<AgentBoardBoardTask> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

async function addBoardTaskComment(
  projectId: string,
  taskId: number,
  message: string,
): Promise<AgentBoardBoardTask> {
  const resp = await fetch(`${API}/projects/${projectId}/board-tasks/${taskId}/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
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

function getRuntimeLineClass(kind: TaskRuntimeSummary["kind"]) {
  if (kind === "success") return "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400"
  if (kind === "error") return "border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-400"
  if (kind === "running") return "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-400"
  return "border-[hsl(var(--border))] bg-[hsl(var(--muted))]/45 text-[hsl(var(--muted-foreground))]"
}

function formatTaskClock(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

function formatRelativeTime(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  const diffMs = Date.now() - date.getTime()
  const diffMinutes = Math.max(0, Math.floor(diffMs / 60000))
  if (diffMinutes < 1) return "刚刚"
  if (diffMinutes < 60) return `${diffMinutes}m`
  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) return `${diffHours}h`
  return `${Math.floor(diffHours / 24)}d`
}

function taskScopeLabel(task: AgentBoardBoardTask) {
  const text = `${task.title} ${task.description}`.toLowerCase()
  if (text.includes("ui") || text.includes("前端") || text.includes("页面")) return "frontend"
  if (text.includes("api") || text.includes("后端") || text.includes("数据库")) return "backend"
  if (text.includes("测试") || text.includes("验证")) return "qa"
  if (text.includes("readme") || text.includes("文档")) return "docs"
  return "app"
}

function StatusFlowIcon({ status, size = 14 }: { status: string; size?: number }) {
  const commonClass = "shrink-0"
  if (status === "todo") {
    return <CircleDashed size={size} className={`${commonClass} text-violet-600`} aria-label="Todo" />
  }
  if (status === "running") {
    return <RefreshCw size={size} className={`${commonClass} text-orange-600`} aria-label="Running" />
  }
  if (status === "review") {
    return <CircleDot size={size} className={`${commonClass} text-emerald-600`} aria-label="Review" />
  }
  if (status === "done") {
    return <CircleCheck size={size} className={`${commonClass} text-blue-600`} aria-label="Done" />
  }
  if (status === "archive") {
    return <Archive size={size} className={`${commonClass} text-slate-500`} aria-label="Archive" />
  }
  return null
}

function AssigneeAvatar({ name, type }: { name: string; type: AssigneeType }) {
  if (type === "agent") {
    return (
      <span
        className="inline-flex h-6 w-6 items-center justify-center rounded-[8px] bg-[#5b5bd6] text-white shadow-[0_0_0_3px_hsl(var(--card))]"
        title={name}
      >
        <Bot size={14} />
      </span>
    )
  }

  const [start, end] = getAssigneeColors(name, type)
  return (
    <span className="relative inline-flex h-6 w-6 items-center justify-center" title={name}>
      <span
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-medium text-white shadow-sm"
        style={{ background: `linear-gradient(135deg, ${start} 0%, ${end} 100%)`, color: "#fff" }}
      >
        {getAssigneeInitial(name)}
      </span>
    </span>
  )
}

function getTaskConversationUrl(task: AgentBoardBoardTask, projectId: string) {
  if (!task.session_id) return null
  return `/p/${projectId}/chat/${task.session_id}`
}

interface TaskDialogState {
  mode: "create" | "edit"
  lane: ProgressLaneKey
  task: AgentBoardBoardTask | null
}

export function AgentBoardPanel({
  projectId,
  project,
  variant = "columns",
  initialTaskId = null,
  initialView = "board",
  routeBase,
  surface = "card",
}: {
  projectId: string
  project: AgentBoardProjectBoardProject | null
  variant?: BoardVariant
  initialTaskId?: number | null
  initialView?: "board" | "list"
  routeBase?: string
  surface?: "card" | "embedded"
}) {
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const [dialogState, setDialogState] = useState<TaskDialogState | null>(null)
  const [titleInput, setTitleInput] = useState("")
  const [descriptionInput, setDescriptionInput] = useState("")
  const [assigneeType, setAssigneeType] = useState<AssigneeType>("user")
  const [selectedHuman, setSelectedHuman] = useState("")
  const [selectedAgentId, setSelectedAgentId] = useState<number | "">("")
  const [statusInput, setStatusInput] = useState<ProgressLaneKey>("todo")
  const [assigneeMenuOpen, setAssigneeMenuOpen] = useState(false)
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [actionError, setActionError] = useState("")
  const [startingTaskId] = useState<number | null>(null)
  const [commentInput, setCommentInput] = useState("")
  const [fullView, setFullView] = useState<"board" | "list">(initialView)
  const [visibleStatuses, setVisibleStatuses] = useState<Set<ProgressLaneKey>>(
    () => new Set(PROGRESS_COLUMNS.map((column) => column.key)),
  )
  const syncingTaskIdsRef = useRef<Set<number>>(new Set())
  const syncingReviewTaskIdsRef = useRef<Set<number>>(new Set())
  const dragTaskIdRef = useRef<number | null>(null)
  const [dragOverColumnKey, setDragOverColumnKey] = useState<string | null>(null)

  const tasksQuery = useQuery({
    queryKey: ["agent-board", "board-tasks", projectId],
    queryFn: () => fetchBoardTasks(projectId),
    enabled: !!projectId,
  })
  const agentConfigsQuery = useQuery({
    queryKey: ["agent-board", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const projectSessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })

  const tasks = tasksQuery.data ?? []
  const agentConfigs = agentConfigsQuery.data ?? []
  const projectSessions = projectSessionsQuery.data ?? []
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
            .filter((item) => item.session_id && isRunningSessionStatus(sessionStatusById[item.session_id]))
            .map((item) => item.session_id as string),
        ),
      ),
    [sessionStatusById, tasks],
  )
  const taskRuntimeBySession = useMemo(() => {
    const runtimeMap: Record<string, TaskRuntimeSummary> = {}
    for (const task of tasks) {
      if (!task.session_id) continue
      const messages = chatMessagesBySession[task.session_id] ?? []
      const submitPayload = getLatestSubmitPayload(messages)
      if (submitPayload) {
        runtimeMap[task.session_id] = {
          kind: submitPayload.errMsg ? "error" : "success",
          text: submitPayload.description || (submitPayload.errMsg ? "执行失败" : "执行完成"),
        }
        continue
      }
      const description = getLatestToolDescription(messages) || task.runtime_description || ""
      const runtimeState = task.runtime_state === "error" || task.runtime_state === "success" ? task.runtime_state : null
      if (runtimeState) {
        runtimeMap[task.session_id] = {
          kind: runtimeState,
          text: description || (runtimeState === "error" ? "执行失败" : "执行完成"),
        }
        continue
      }
      if (isRunningSessionStatus(sessionStatusById[task.session_id])) {
        runtimeMap[task.session_id] = { kind: "running", text: description || "智能体执行中" }
      } else if (description) {
        runtimeMap[task.session_id] = { kind: "idle", text: description }
      }
    }
    return runtimeMap
  }, [chatMessagesBySession, sessionStatusById, tasks])
  const activeTask = dialogState?.task ?? null
  const activeTaskCurrent = activeTask ? (tasks.find((task) => task.id === activeTask.id) ?? activeTask) : null
  const activeTaskSessionId = activeTaskCurrent?.session_id ?? null
  const taskReportQuery = useQuery({
    queryKey: ["agent-board", "board-task-report", projectId, activeTaskSessionId],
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
    queryKey: ["agent-board", "board-task-events", projectId, activeTask?.id],
    queryFn: async () => {
      if (!activeTask) return []
      return fetchTaskEvents(projectId, activeTask.id)
    },
    enabled: !!projectId && !!activeTask,
  })
  const activeTaskEvents = taskEventsQuery.data ?? []
  const activeTaskReport = taskReportQuery.data ?? ""
  const activeTaskCompletionEvent = [...activeTaskEvents].reverse().find((event) => event.kind === "submit_result")
  const activeTaskReportText =
    activeTaskReport || activeTaskCompletionEvent?.description || activeTaskCurrent?.runtime_description || ""
  const activeUserEvents = activeTaskEvents.filter((event) => event.actor === "user" || event.kind === "user_comment")
  const activeProcessEvents = activeTaskEvents.filter((event) => event.actor !== "user" && event.kind !== "user_comment")
  const assigneeOptions = useMemo<AssigneeOption[]>(
    () => [
      ...agentConfigs.map((item) => ({
        id: `agent:${item.id}`,
        name: displayAssigneeName(item.alias),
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
  const filteredTasks = useMemo(
    () => tasks.filter((item) => visibleStatuses.has(item.status)),
    [tasks, visibleStatuses],
  )
  const activeFilterCount = BOARD_COLUMNS.filter((column) =>
    column.statuses.some((status) => visibleStatuses.has(status)),
  ).length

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

  useEffect(() => {
    const socket = getSocket()
    for (const sessionId of taskSessionIds) {
      if (isRunningSessionStatus(sessionStatusById[sessionId])) {
        socket.attachSession(sessionId)
      }
    }
  }, [sessionStatusById, taskSessionIds])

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
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
    },
  })

  const updateTaskMutation = useMutation({
    mutationFn: ({ taskId, payload }: { taskId: number; payload: Record<string, unknown> }) =>
      updateBoardTask(projectId, taskId, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
    },
  })

  const addCommentMutation = useMutation({
    mutationFn: ({ taskId, message }: { taskId: number; message: string }) =>
      addBoardTaskComment(projectId, taskId, message),
    onSuccess: (_, variables) => {
      setCommentInput("")
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
      void queryClient.invalidateQueries({
        queryKey: ["agent-board", "board-task-events", projectId, variables.taskId],
      })
    },
  })

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    const projectIdNumber = Number(projectId)
    const queryKey = ["agent-board", "board-tasks", projectId] as const
    const applyTaskChange = (event: AgentBoardBoardTaskChangedEvent) => {
      if (event.project_id !== projectIdNumber || !event.task) return
      const changedTask = event.task
      queryClient.setQueryData<AgentBoardBoardTask[]>(queryKey, (current) => {
        const tasks = current ?? []
        if (event.action === "deleted") {
          return tasks.filter((item) => item.id !== changedTask.id)
        }
        const index = tasks.findIndex((item) => item.id === changedTask.id)
        if (index === -1) return [...tasks, changedTask]
        const next = tasks.slice()
        next[index] = changedTask
        return next
      })
      void queryClient.invalidateQueries({ queryKey })
    }

    socket.subscribeAgentBoardProject(projectIdNumber)
    const off = socket.onAgentBoardTaskChanged(applyTaskChange)
    return () => {
      off()
      socket.unsubscribeAgentBoardProject(projectIdNumber)
    }
  }, [projectId, queryClient])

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
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [allStoreSessions, projectId, projectSessions, queryClient, tasks])

  useEffect(() => {
    const candidates = tasks
      .filter((task) => task.session_id && task.status !== "review" && task.status !== "done" && task.status !== "archive")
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
          await updateBoardTask(projectId, taskId, { status: "review" })
        } catch {
          // ignore background sync failure
        } finally {
          syncingReviewTaskIdsRef.current.delete(taskId)
        }
      }
      if (!cancelled) {
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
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
    setSelectedHuman("")
    setSelectedAgentId("")
    setStatusInput("todo")
    setAssigneeMenuOpen(false)
    setStatusMenuOpen(false)
    setActionError("")
    setCommentInput("")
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
    (task: AgentBoardBoardTask) => {
      setTitleInput(task.title)
      setDescriptionInput(task.description ?? "")
      setAssigneeType(task.assignee_type)
      setSelectedHuman(task.assignee_type === "user" ? task.assignee_name || "" : "")
      setSelectedAgentId(task.assignee_type === "agent" && task.agent_config_id ? task.agent_config_id : "")
      setStatusInput(task.status)
      setAssigneeMenuOpen(false)
      setStatusMenuOpen(false)
      setActionError("")
      setCommentInput("")
      setDialogState({ mode: "edit", lane: task.status, task })
    },
    [],
  )

  useEffect(() => {
    setFullView(initialView)
  }, [initialView])

  useEffect(() => {
    if (!initialTaskId || tasks.length === 0) {
      if (!initialTaskId && dialogState?.mode === "edit") {
        setDialogState(null)
      }
      return
    }
    const task = tasks.find((item) => item.id === initialTaskId)
    if (!task) return
    if (dialogState?.mode === "edit" && dialogState.task?.id === task.id) return
    hydrateEditForm(task)
  }, [dialogState, hydrateEditForm, initialTaskId, tasks])

  const handleCardClick = useCallback((task: AgentBoardBoardTask) => {
    if (routeBase) {
      navigate(`${routeBase}/${task.id}`)
      return
    }
    hydrateEditForm(task)
  }, [hydrateEditForm, navigate, routeBase])

  const closeTaskDetail = useCallback(() => {
    setDialogState(null)
    if (routeBase) {
      navigate(routeBase)
    }
  }, [navigate, routeBase])

  const updateFullView = useCallback(
    (view: "board" | "list") => {
      setFullView(view)
      if (routeBase) {
        navigate(view === "list" ? `${routeBase}?view=list` : routeBase)
      }
    },
    [navigate, routeBase],
  )

  const handleAddComment = useCallback(async () => {
    const task = dialogState?.task
    const message = commentInput.trim()
    if (!task || !message) return
    setActionError("")
    try {
      await addCommentMutation.mutateAsync({ taskId: task.id, message })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "追加评论失败")
    }
  }, [addCommentMutation, commentInput, dialogState])

  const handleSubmit = useCallback(async () => {
    const trimmedTitle = titleInput.trim()
    if (!trimmedTitle) {
      setActionError("请输入任务标题")
      return
    }
    setActionError("")

    if (dialogState?.mode === "create") {
      await createTaskMutation.mutateAsync({
        title: trimmedTitle,
        description: descriptionInput.trim(),
        status: assigneeType === "user" ? "todo" : statusInput,
        assignee_type: assigneeType,
        assignee_name:
          assigneeType === "user"
            ? selectedHuman
            : (agentConfigs.find((item) => item.id === selectedAgentId)?.alias ?? ""),
        agent_config_id: assigneeType === "agent" && typeof selectedAgentId === "number" ? selectedAgentId : null,
      })
      closeTaskDetail()
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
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
        agent_config_id: assigneeType === "agent" && typeof selectedAgentId === "number" ? selectedAgentId : null,
        clear_agent_config_id: assigneeType === "user",
      },
    })
    closeTaskDetail()
    void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
  }, [
    activeTaskCurrent,
    agentConfigs,
    assigneeType,
    createTaskMutation,
    closeTaskDetail,
    dialogState,
    projectId,
    queryClient,
    selectedAgentId,
    descriptionInput,
    selectedHuman,
    statusInput,
    titleInput,
    updateTaskMutation,
  ])

  const activeTaskConversationUrl = activeTaskCurrent ? getTaskConversationUrl(activeTaskCurrent, projectId) : null
  const activeTaskIsRunning = activeTaskCurrent?.session_id
    ? isRunningSessionStatus(sessionStatusById[activeTaskCurrent.session_id])
    : false
  const isSubmitting = createTaskMutation.isPending || updateTaskMutation.isPending || addCommentMutation.isPending
  const canMarkDone = dialogState?.mode === "edit" && activeTaskCurrent?.status === "review"
  const availableStatusOptions = PROGRESS_COLUMNS.filter((item) => item.key !== "done" || canMarkDone)
  const activeRuntime = activeTaskCurrent?.session_id ? taskRuntimeBySession[activeTaskCurrent.session_id] : null
  const projectRepoUrl = project?.gitea_repo?.startsWith("http") ? project.gitea_repo : ""
  const activeTaskExternalUrl = activeTaskCurrent?.runtime_pr_url || projectRepoUrl
  const activeScopeLabel = activeTaskCurrent ? taskScopeLabel(activeTaskCurrent) : ""
  const activeAssigneeName = assigneeType === "user"
    ? selectedHuman
    : displayAssigneeName(selectedAssigneeOption?.name || activeTaskCurrent?.assignee_name || "开发智能体")
  const activeStatus = assigneeType === "user" ? "todo" : statusInput
  // 详情只读展示用任务的实时状态（智能体可能在后台推进），而非打开时捕获的 statusInput。
  const displayStatus = activeTaskCurrent?.status ?? activeStatus
  const compactTasks = boardColumns.flatMap((column) =>
    column.items.map((item) => ({
      item,
      runtime: item.session_id ? taskRuntimeBySession[item.session_id] : null,
    })),
  )
  const hasVisibleBoardTask = boardColumns.some((column) => column.items.length > 0)
  const isRouteTaskDetail = Boolean(initialTaskId)

  return (
    <>
      {isRouteTaskDetail ? (
        !dialogState ? (
          <div className="grid h-full min-h-0 place-items-center bg-[hsl(var(--card))] text-sm text-[hsl(var(--muted-foreground))]">
            加载任务详情中...
          </div>
        ) : null
      ) : variant === "compact" ? (
        <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
          <div className="shrink-0 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
            <div>
              <div className="text-sm font-bold">任务进度</div>
              <div className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                {tasks.length} 个任务
              </div>
            </div>
            <div className="mt-3 flex min-h-7 gap-1.5 overflow-x-auto pt-px pb-1">
              {boardColumns.map((column) => (
                <span
                  key={column.key}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-semibold ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
                  style={getProgressStatusPillStyle(column.key)}
                >
                  <span>{column.title}</span>
                  <span>{column.items.length}</span>
                </span>
              ))}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-3">
            {compactTasks.length === 0 ? (
              <EmptyTaskGuidance compact />
            ) : (
              <div className="space-y-2">
                {compactTasks.map(({ item, runtime }) => (
                  <button
                    key={item.id}
                    type="button"
                    className="block w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-left shadow-sm transition-colors hover:bg-[hsl(var(--muted))]/35"
                    onClick={() => void handleCardClick(item)}
                  >
                    <div className="flex items-start gap-2">
                      <span className="shrink-0 rounded-md bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                        #{item.id}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 text-[12.5px] font-semibold leading-5 text-[hsl(var(--foreground))]">
                          {item.title}
                        </div>
                        {item.description ? (
                          <div className="mt-2 line-clamp-2 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
                            {displayTaskText(item.description)}
                          </div>
                        ) : null}
                      </div>
                      <span
                        className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold ${PROGRESS_STATUS_PILL_CLASS[item.status]}`}
                        style={getProgressStatusPillStyle(item.status)}
                      >
                        {PROGRESS_STATUS_LABEL[item.status]}
                      </span>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <AssigneeAvatar name={item.assignee_name || "未"} type={item.assignee_type} />
                        <span className="max-w-[120px] truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                          {displayAssigneeName(item.assignee_name) || "未分配"}
                        </span>
                      </div>
                      {runtime ? (
                        <span className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border px-2 py-1 text-[10px] ${getRuntimeLineClass(runtime.kind)}`}>
                          {runtime.kind === "running" ? <Loader2 size={11} className="animate-spin" /> : null}
                          <span className="truncate">{displayTaskText(runtime.text)}</span>
                        </span>
                      ) : item.session_id ? (
                        <span className="inline-flex items-center gap-1 rounded border border-[hsl(var(--border))] px-1.5 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                          <ArrowUpRight size={11} />
                          会话
                        </span>
                      ) : (
                        <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                          {item.assignee_type === "agent" ? "准备中" : "待处理"}
                        </span>
                      )}
                      {item.runtime_pr_url ? (
                        <span className="inline-flex items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                          <ArrowUpRight size={11} />
                          变更
                        </span>
                      ) : null}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div
          className={
            surface === "embedded"
              ? "flex h-full min-h-0 flex-col overflow-hidden bg-[hsl(var(--card))]"
              : "flex h-[calc(100vh-180px)] min-h-0 flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
          }
        >
          <div className="flex h-12 shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-4">
            <div className="inline-flex rounded-lg bg-[hsl(var(--muted))] p-0.5">
              <button
                type="button"
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-medium ${
                  fullView === "board"
                    ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                    : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                }`}
                onClick={() => updateFullView("board")}
              >
                <Kanban size={13} />
                看板
              </button>
              <button
                type="button"
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-medium ${
                  fullView === "list"
                    ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                    : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                }`}
                onClick={() => updateFullView("list")}
              >
                <List size={13} />
                列表
              </button>
            </div>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {filteredTasks.length} / {tasks.length} 个任务
            </span>
            <div className="flex-1" />
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] px-3 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  title="筛选"
                >
                  <SlidersHorizontal size={13} />
                  筛选
                  {activeFilterCount < BOARD_COLUMNS.length ? (
                    <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
                      {activeFilterCount}
                    </span>
                  ) : null}
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-52 p-2">
                <div className="px-2 pb-2 pt-1 text-xs font-medium text-[hsl(var(--foreground))]">显示状态</div>
                <div className="grid gap-1">
                  {BOARD_COLUMNS.map((column) => {
                    const checked = column.statuses.every((status) => visibleStatuses.has(status))
                    return (
                    <label
                      key={column.key}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-[hsl(var(--muted))]"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(event) => {
                          const checked = event.target.checked
                          setVisibleStatuses((current) => {
                            const next = new Set(current)
                            for (const status of column.statuses) {
                              if (checked) {
                                next.add(status)
                              } else {
                                next.delete(status)
                              }
                            }
                            return next
                          })
                        }}
                      />
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
                        style={getProgressStatusPillStyle(column.key)}
                      >
                        <StatusFlowIcon status={column.key} size={12} />
                        {column.title}
                      </span>
                    </label>
                    )
                  })}
                </div>
                <div className="mt-2 flex items-center justify-between border-t border-[hsl(var(--border))] px-2 pt-2">
                  <button
                    type="button"
                    className="text-xs text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                    onClick={() => setVisibleStatuses(new Set())}
                  >
                    清空
                  </button>
                  <button
                    type="button"
                    className="text-xs font-medium text-[hsl(var(--primary))]"
                    onClick={() => setVisibleStatuses(new Set(PROGRESS_COLUMNS.map((column) => column.key)))}
                  >
                    全部
                  </button>
                </div>
              </PopoverContent>
            </Popover>
          </div>

          {fullView === "list" ? (
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <h2 className="text-[18px] font-extrabold tracking-normal text-[hsl(var(--foreground))]">
                      任务进度
                    </h2>
                    <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      {filteredTasks.length} 个任务
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {boardColumns.map((column) => (
                      <span
                        key={column.key}
                        className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-semibold ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
                        style={getProgressStatusPillStyle(column.key)}
                      >
                        <StatusFlowIcon status={column.key} size={12} />
                        <span>{column.title}</span>
                        <span>{column.items.length}</span>
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              <table className="w-full min-w-[900px] border-separate border-spacing-0 text-left text-xs">
                <thead className="sticky top-0 z-10 bg-[hsl(var(--card))] text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[hsl(var(--muted-foreground))]">
                  <tr>
                    <th className="border-b border-[hsl(var(--border))] px-5 py-3">任务</th>
                    <th className="w-28 border-b border-[hsl(var(--border))] px-3 py-3">状态</th>
                    <th className="w-36 border-b border-[hsl(var(--border))] px-3 py-3">分配给</th>
                    <th className="w-48 border-b border-[hsl(var(--border))] px-3 py-3 text-right">进展</th>
                  </tr>
                </thead>
                <tbody>
                  {boardColumns.flatMap((column) =>
                    column.items.map((item) => {
                      const runtime = item.session_id ? taskRuntimeBySession[item.session_id] : null
                      return (
                        <tr key={item.id} className="bg-[hsl(var(--card))] hover:bg-[hsl(var(--muted))]/45">
                          <td className="border-b border-[hsl(var(--border))] px-5 py-3.5 align-top">
                            <button type="button" className="w-full text-left" onClick={() => void handleCardClick(item)}>
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="shrink-0 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10.5px] text-[hsl(var(--muted-foreground))]">
                                  #{item.id}
                                </span>
                                <span className="truncate text-[13px] font-medium text-[hsl(var(--foreground))]">{item.title}</span>
                              </div>
                              {item.description ? (
                                <div className="mt-1 line-clamp-1 text-[11.5px] text-[hsl(var(--muted-foreground))]">
                                  {displayTaskText(item.description)}
                                </div>
                              ) : null}
                            </button>
                          </td>
                          <td className="border-b border-[hsl(var(--border))] px-3 py-3.5 align-top">
                            <span
                              className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium ${PROGRESS_STATUS_PILL_CLASS[item.status]}`}
                              style={getProgressStatusPillStyle(item.status)}
                            >
                              <StatusFlowIcon status={item.status} size={12} />
                              {PROGRESS_STATUS_LABEL[item.status]}
                            </span>
                          </td>
                          <td className="border-b border-[hsl(var(--border))] px-3 py-3.5 align-top">
                            <div className="flex min-w-0 items-center gap-2">
                              <AssigneeAvatar name={item.assignee_name || "未"} type={item.assignee_type} />
                              <span className="truncate text-[12px] text-[hsl(var(--muted-foreground))]">
                                {displayAssigneeName(item.assignee_name) || "未分配"}
                              </span>
                            </div>
                          </td>
                          <td className="border-b border-[hsl(var(--border))] px-3 py-3.5 align-top">
                            <div className="flex justify-end gap-1.5">
                              {runtime ? (
                                <span className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-[11px] ${getRuntimeLineClass(runtime.kind)}`}>
                                  {runtime.kind === "running" ? <Loader2 size={11} className="animate-spin" /> : null}
                                  <span className="truncate">{displayTaskText(runtime.text)}</span>
                                </span>
                              ) : (
                                <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                                  {item.assignee_type === "agent" ? "待执行" : "待处理"}
                                </span>
                              )}
                              {item.runtime_pr_url ? (
                                <button
                                  type="button"
                                  className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400 dark:hover:bg-emerald-900"
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    window.open(item.runtime_pr_url, "_blank", "noopener,noreferrer")
                                  }}
                                >
                                  变更
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      )
                    }),
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
              <div
                className="relative grid h-full min-w-[1220px]"
                style={{ gridTemplateColumns: `repeat(${Math.max(boardColumns.length, 1)}, minmax(0, 1fr))` }}
              >
                {!hasVisibleBoardTask ? <EmptyBoardGuidance /> : null}
            {boardColumns.map((column) => (
              <section
                key={column.key}
                className={`flex h-full min-w-0 flex-col overflow-hidden border-r border-[hsl(var(--border))] last:border-r-0 transition-shadow ${PROGRESS_COLUMN_BG_CLASS[column.key]} ${dragOverColumnKey === column.key ? "ring-2 ring-[hsl(var(--primary))]" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault()
                  if (dragOverColumnKey !== column.key) setDragOverColumnKey(column.key)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                    setDragOverColumnKey(null)
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragOverColumnKey(null)
                  const taskId = dragTaskIdRef.current
                  dragTaskIdRef.current = null
                  if (taskId == null) return
                  const targetStatus = column.createStatus ?? column.statuses[0]
                  if (!targetStatus) return
                  const task = tasks.find((t) => t.id === taskId)
                  if (task && column.statuses.includes(task.status)) return
                  updateTaskMutation.mutate({ taskId, payload: { status: targetStatus } })
                }}
              >
                <div className="flex items-center gap-2 px-3.5 pb-2.5 pt-3.5">
                  <StatusFlowIcon status={column.key} />
                  <strong className="text-[12.5px] font-semibold">{column.title}</strong>
                  <span className="text-[11px] text-[hsl(var(--muted-foreground))]">{column.items.length}</span>
                  {column.createStatus ? (
                    <button
                      type="button"
                      className="ml-auto grid h-6 w-6 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={() => {
                        if (column.createStatus) openCreateDialog(column.createStatus)
                      }}
                      title="创建任务"
                    >
                      <Plus size={15} />
                    </button>
                  ) : (
                    <span className="ml-auto h-6 w-6" />
                  )}
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2.5 pb-3">
                  {column.items.map((item) => {
                    if (column.key === "archive") {
                      return (
                        <div
                          key={item.id}
                          draggable
                          onDragStart={() => { dragTaskIdRef.current = item.id }}
                          onDragEnd={() => { dragTaskIdRef.current = null; setDragOverColumnKey(null) }}
                          className="flex w-full cursor-grab items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-xs active:cursor-grabbing"
                        >
                          <span className="shrink-0 font-mono text-[10.5px] text-[hsl(var(--muted-foreground))]">#{item.id}</span>
                          <span className="min-w-0 flex-1 truncate text-[12px] text-[hsl(var(--muted-foreground))]">{item.title}</span>
                        </div>
                      )
                    }
                    const runtime = item.session_id ? taskRuntimeBySession[item.session_id] : null
                    return (
                      <div
                        key={item.id}
                        draggable
                        onDragStart={() => {
                          dragTaskIdRef.current = item.id
                        }}
                        onDragEnd={() => {
                          dragTaskIdRef.current = null
                          setDragOverColumnKey(null)
                        }}
                        className={`group w-full cursor-grab rounded-[10px] border bg-[hsl(var(--card))] px-3 py-3 text-left text-xs transition hover:shadow-sm active:cursor-grabbing ${CARD_BORDER_CLASS[item.status]}`}
                      >
                        <div className="flex items-start gap-2">
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left text-[13px] leading-snug text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))]"
                            onClick={() => void handleCardClick(item)}
                          >
                            {item.title}
                          </button>
                          <span className="shrink-0 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10.5px] text-[hsl(var(--muted-foreground))]">
                            #{item.id}
                          </span>
                        </div>
                        <div className="mt-2.5 flex items-center gap-1.5">
                          <AssigneeAvatar name={item.assignee_name || "未"} type={item.assignee_type} />
                          {item.assignee_name ? null : (
                            <span className="text-[11.5px] text-[hsl(var(--muted-foreground))]">未分配</span>
                          )}
                        </div>
                        {runtime ? (
                          <div
                            className={`mt-2.5 flex items-center gap-1.5 rounded-[7px] border px-2 py-1.5 text-[11px] ${getRuntimeLineClass(runtime.kind)}`}
                          >
                            {runtime.kind === "running" ? <Loader2 size={11} className="animate-spin" /> : null}
                            <span className="truncate">{displayTaskText(runtime.text)}</span>
                          </div>
                        ) : item.assignee_type === "agent" ? (
                          <div className="mt-2.5 rounded-[7px] border border-violet-200 bg-violet-50 px-2 py-1.5 text-[11px] text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-400">
                            分配给智能体后自动开始
                          </div>
                        ) : null}
                        {item.runtime_pr_url ? (
                          <button
                            type="button"
                            className="mt-2 inline-flex items-center gap-1 rounded-[7px] border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400 dark:hover:bg-emerald-900"
                            onClick={(event) => {
                              event.stopPropagation()
                              window.open(item.runtime_pr_url, "_blank", "noopener,noreferrer")
                            }}
                          >
                            <ArrowUpRight size={11} />
                            <span>查看变更</span>
                          </button>
                        ) : null}
                        <div className="mt-2.5 flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                            {item.session_id || (item.assignee_type === "agent" ? "智能体任务准备中" : "待人工处理")}
                          </span>
                          {item.session_id ? (
                            <Link
                              href={getTaskConversationUrl(item, projectId)!}
                              className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-[hsl(var(--border))] px-2 py-1 text-[10.5px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                              onClick={(event) => event.stopPropagation()}
                              title="这是任务卡片上的后台对话，会在对话页中展示"
                            >
                              <ArrowUpRight size={10} />
                              <span>卡片后台对话</span>
                            </Link>
                          ) : startingTaskId === item.id ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                              <Loader2 size={12} className="animate-spin" />
                              <span>启动中</span>
                            </span>
                          ) : (
                            <span />
                          )}
                        </div>
                      </div>
                    )
                  })}
                  {column.items.length === 0 ? (
                    hasVisibleBoardTask ? <EmptyColumnPlaceholder /> : null
                  ) : null}
                </div>
              </section>
            ))}
              </div>
            </div>
          )}
        </div>
      )}

      {dialogState ? (
        <div
          className={
            isRouteTaskDetail
              ? "flex h-full min-h-0 bg-[hsl(var(--card))]"
              : "fixed inset-0 z-50 flex items-center justify-center bg-black/35 px-6 py-8"
          }
        >
          <div
            className={
              isRouteTaskDetail
                ? "flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--card))]"
                : "flex h-[min(780px,calc(100vh-64px))] w-full max-w-[1240px] flex-col overflow-hidden rounded-[16px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[0_24px_80px_rgba(0,0,0,0.18)]"
            }
          >
            <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-7">
              <span className="truncate text-xs text-[hsl(var(--muted-foreground))]">
                {getProjectDisplayName(project)}
              </span>
              <span className="text-[hsl(var(--muted-foreground))]">/</span>
              <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                {activeTaskCurrent ? `#${activeTaskCurrent.id}` : "新建"}
              </span>
              <div className="flex-1" />
              {activeTaskExternalUrl ? (
                <button
                  type="button"
                  className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[hsl(var(--border))] px-3 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => window.open(activeTaskExternalUrl, "_blank", "noopener,noreferrer")}
                >
                  <ArrowUpRight size={13} />
                  查看任务来源
                </button>
              ) : null}
              {!isRouteTaskDetail ? (
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  onClick={closeTaskDetail}
                  title="关闭"
                >
                  <X size={18} />
                </button>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-1">
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="min-h-0 flex-1 overflow-y-auto px-8 py-7">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium ${PROGRESS_STATUS_PILL_CLASS[activeStatus]}`}
                      style={getProgressStatusPillStyle(activeStatus)}
                    >
                      <StatusFlowIcon status={activeStatus} size={14} />
                      {PROGRESS_STATUS_LABEL[activeStatus]}
                    </span>
                    {activeTaskIsRunning ? (
                      <span className="rounded-md border border-violet-200 bg-violet-50 px-2 py-1 text-[11px] font-medium text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-400">
                        智能体执行中
                      </span>
                    ) : null}
                  </div>

                  {dialogState.mode === "create" ? (
                    <textarea
                      value={titleInput}
                      onChange={(event) => setTitleInput(event.target.value)}
                      placeholder="任务标题"
                      rows={2}
                      className="mt-4 min-h-[58px] w-full resize-none border-0 bg-transparent px-0 py-0 text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
                    />
                  ) : (
                    <div className="mt-4 text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-[hsl(var(--foreground))]">
                      {titleInput}
                    </div>
                  )}
                  {dialogState.mode === "create" ? (
                    <textarea
                      value={descriptionInput}
                      onChange={(event) => setDescriptionInput(event.target.value)}
                      placeholder="添加任务背景、输入与验收标准..."
                      className="mt-5 min-h-20 w-full resize-none border-0 border-b border-[hsl(var(--border))] bg-transparent px-0 pb-5 text-[13.5px] leading-7 text-[hsl(var(--muted-foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
                    />
                  ) : (
                    <div className="mt-4 border-b border-[hsl(var(--border))] pb-5 text-[13.5px] leading-7 text-[hsl(var(--muted-foreground))]">
                      {descriptionInput ? <MarkdownContent>{descriptionInput}</MarkdownContent> : "暂无任务描述"}
                    </div>
                  )}

                  <div className="mt-6 text-[11px] font-semibold uppercase tracking-[0.06em] text-[hsl(var(--muted-foreground))]">
                    对话与活动
                  </div>
                  <div className="mt-5 space-y-4">
                    {activeTaskCurrent ? (
                      <div className="flex items-center gap-3">
                        <AssigneeAvatar name={activeAssigneeName} type="agent" />
                        <span className="text-[12.5px] text-[hsl(var(--muted-foreground))]">
                          卡片创建并指派给智能体 · 当前{PROGRESS_STATUS_DISPLAY[activeTaskCurrent.status]}
                        </span>
                        <span className="ml-auto text-[11px] text-[hsl(var(--muted-foreground))]">
                          {formatRelativeTime(activeTaskCurrent.created_at)}
                        </span>
                      </div>
                    ) : null}

                    {activeUserEvents.map((event) => (
                      <div key={event.id} className="flex gap-3">
                        <div className="mt-1 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[hsl(var(--muted))] text-[11px] font-semibold text-[hsl(var(--muted-foreground))]">
                          用户
                        </div>
                        <div className="min-w-0 flex-1 rounded-[10px] border border-[hsl(var(--border))] bg-white px-4 py-3">
                          <div className="mb-1 flex items-center gap-2">
                            <span className="text-[12.5px] font-semibold text-[hsl(var(--foreground))]">用户补充</span>
                            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">{formatRelativeTime(event.created_at)}</span>
                          </div>
                          <div className="whitespace-pre-wrap text-[13px] leading-6 text-[hsl(var(--muted-foreground))]">
                            {displayTaskText(event.description)}
                          </div>
                        </div>
                      </div>
                    ))}

                    {activeTaskReportText || activeProcessEvents.length > 0 ? (
                      <div className="flex gap-3">
                        <div className="mt-1">
                          <AssigneeAvatar name={activeAssigneeName} type="agent" />
                        </div>
                      <div className="min-w-0 flex-1 rounded-[10px] border border-emerald-100 bg-emerald-50 px-4 py-3 dark:border-emerald-800 dark:bg-emerald-950/40">
                        <div className="mb-2 flex items-center gap-2">
                          <span className="h-2 w-2 rounded-full bg-emerald-500" />
                          <span className="text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-400">
                            智能体 · {activeTaskIsRunning ? "执行中" : "本轮完成"}
                          </span>
                          <span className="text-[11px] text-emerald-700 dark:text-emerald-300">
                            {activeTaskCompletionEvent?.created_at ? formatRelativeTime(activeTaskCompletionEvent.created_at) : ""}
                          </span>
                        </div>
                        <div className="whitespace-pre-wrap text-[13px] leading-6 text-emerald-950/80 dark:text-emerald-100">
                          {displayTaskText(activeTaskReportText || activeRuntime?.text || "智能体已开始处理该任务。")}
                        </div>
                        {activeProcessEvents.length > 0 ? (
                          <div className="mt-3 overflow-hidden rounded-[9px] border border-emerald-100 bg-white dark:border-emerald-800 dark:bg-emerald-950/30">
                            <div className="flex items-center gap-2 border-b border-emerald-50 px-3 py-2 dark:border-emerald-800">
                              <ChevronDown size={13} className="text-emerald-700 dark:text-emerald-300" />
                              <span className="text-[11.5px] text-emerald-700 dark:text-emerald-400">执行过程</span>
                              <span className="font-mono text-[10.5px] text-emerald-400">
                                {activeProcessEvents.length} 步处理过程
                              </span>
                              <span className="ml-auto text-[10.5px] text-emerald-400">展开</span>
                            </div>
                            <div className="max-h-32 overflow-y-auto bg-[#fbfefc] px-3 py-2 dark:bg-transparent">
                              {activeProcessEvents.slice(0, 6).map((event, index) => {
                                const isLast = index === Math.min(activeProcessEvents.length, 6) - 1
                                return (
                                  <div key={event.id} className="relative flex gap-2 pb-2 last:pb-0">
                                    {!isLast ? (
                                      <span className="absolute left-[4px] top-[11px] bottom-[-2px] w-px bg-emerald-100 dark:bg-emerald-800" />
                                    ) : null}
                                    <span className={`relative z-10 mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${event.kind === "submit_result" ? "bg-emerald-500" : "bg-emerald-100 dark:bg-emerald-800"}`} />
                                    <div className="flex min-w-0 flex-1 items-baseline gap-2">
                                      <span className="min-w-0 flex-1 truncate text-[11.5px] text-[hsl(var(--muted-foreground))]">
                                        {displayTaskText(event.description)}
                                      </span>
                                      <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                                        {formatTaskClock(event.created_at)}
                                      </span>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        ) : null}
                        <div className="mt-3 flex flex-wrap gap-2">
                          {activeTaskCurrent?.runtime_pr_url ? (
                            <a
                              href={activeTaskCurrent.runtime_pr_url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white"
                            >
                              <ArrowUpRight size={12} />
                              查看变更
                            </a>
                          ) : null}
                          {activeTaskConversationUrl ? (
                            <Link
                              href={activeTaskConversationUrl}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-white px-3 py-1.5 text-xs font-medium text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400"
                              title="这是任务卡片上的后台对话，会在对话页中展示"
                            >
                              <ArrowUpRight size={12} />
                              卡片后台对话
                            </Link>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    ) : activeTaskEvents.length === 0 ? (
                      <div className="rounded-[10px] border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-4 py-8 text-center text-xs text-[hsl(var(--muted-foreground))]">
                        暂无活动记录
                      </div>
                    ) : null}
                  </div>
                </div>

                {dialogState.mode === "edit" ? (
                  <div className="shrink-0 border-t border-[hsl(var(--border))] px-8 py-3">
                    <div className="rounded-[11px] border border-[hsl(var(--border))] bg-white px-3 py-2">
                      <textarea
                        value={commentInput}
                        onChange={(event) => setCommentInput(event.target.value)}
                        placeholder={activeTaskSessionId ? "回复智能体..." : "这个卡片还没有任务会话"}
                        disabled={!activeTaskSessionId || activeTaskIsRunning || addCommentMutation.isPending}
                        rows={1}
                        className="h-8 w-full resize-none border-0 bg-transparent px-1 py-0 text-sm outline-none placeholder:text-[hsl(var(--muted-foreground))] disabled:cursor-not-allowed disabled:opacity-60"
                      />
                      <div className="mt-1.5 flex items-center justify-between gap-3">
                        <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                          你的回复会作为新一轮输入发送给智能体
                        </span>
                        <button
                          type="button"
                          disabled={!activeTaskSessionId || activeTaskIsRunning || addCommentMutation.isPending || !commentInput.trim()}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#5b5bd6] px-4 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60"
                          onClick={() => void handleAddComment()}
                        >
                          {addCommentMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                          发送
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              <aside className="flex w-[296px] shrink-0 flex-col gap-5 overflow-y-auto border-l border-[hsl(var(--border))] bg-[#fbfbfc] px-5 py-6">
                <div>
                  <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[hsl(var(--muted-foreground))]">状态</div>
                  {dialogState.mode === "create" ? (
                    // 新建任务时人工设初始状态是合理动作（且有保存落库）；查看已有任务时
                    // 状态由智能体推进，这里只读展示实时状态，不提供下拉选择。
                    <Popover open={statusMenuOpen} onOpenChange={setStatusMenuOpen}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          disabled={assigneeType === "user"}
                          className="flex h-10 w-full items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-white px-3 text-left text-sm disabled:cursor-not-allowed disabled:text-[hsl(var(--muted-foreground))]"
                        >
                          <StatusFlowIcon status={activeStatus} size={15} />
                          <span>{PROGRESS_STATUS_LABEL[activeStatus]}</span>
                          <ChevronDown size={14} className="ml-auto text-[hsl(var(--muted-foreground))]" />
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
                  ) : (
                    <div className="flex h-10 w-full items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-white px-3 text-sm text-[hsl(var(--foreground))]">
                      <StatusFlowIcon status={displayStatus} size={15} />
                      <span>{PROGRESS_STATUS_LABEL[displayStatus]}</span>
                    </div>
                  )}
                </div>

                <div>
                  <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[hsl(var(--muted-foreground))]">负责人</div>
                  <Popover open={assigneeMenuOpen} onOpenChange={setAssigneeMenuOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="flex h-[62px] w-full items-center gap-3 rounded-lg border border-violet-200 bg-violet-50 px-3 text-left dark:border-violet-800 dark:bg-violet-950/40"
                      >
                        <AssigneeAvatar name={activeAssigneeName} type={assigneeType} />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-[hsl(var(--foreground))]">{activeAssigneeName}</span>
                        {assigneeType === "agent" ? (
                          <span className="rounded-md border border-violet-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-violet-700">
                            自动执行
                          </span>
                        ) : null}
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
                              setStatusInput("todo")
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
                              setSelectedHuman("")
                              setSelectedAgentId(option.agentConfigId ?? "")
                              if (statusInput === "todo") setStatusInput("todo")
                              setAssigneeMenuOpen(false)
                            }}
                          >
                            <AssigneeAvatar name={option.name} type={option.type} />
                            <span>{option.name}</span>
                          </button>
                        ))}
                    </PopoverContent>
                  </Popover>
                </div>

                {activeTaskCurrent ? (
                  <div>
                    <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[hsl(var(--muted-foreground))]">标签</div>
                    <div className="flex flex-wrap gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-white px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <span className="h-2 w-2 rounded-sm bg-[#5b5bd6]" />
                        范围 <b className="font-medium text-[hsl(var(--foreground))]">{activeScopeLabel}</b>
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-white px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <span className="h-2 w-2 rounded-sm bg-orange-600" />
                        进度 <b className="font-medium text-[hsl(var(--foreground))]">{PROGRESS_STATUS_DISPLAY[activeTaskCurrent.status]}</b>
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-white px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <span className="h-2 w-2 rounded-sm bg-[#5b5bd6]" />
                        负责人 <b className="font-medium text-[hsl(var(--foreground))]">{activeAssigneeName}</b>
                      </span>
                    </div>
                  </div>
                ) : null}

                <div className="border-t border-[hsl(var(--border))] pt-5">
                  <div className="grid gap-3 text-xs">
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-[hsl(var(--muted-foreground))]">执行会话</span>
                      <span className="truncate font-mono text-[hsl(var(--foreground))]">{activeTaskCurrent?.session_id ? `...${activeTaskCurrent.session_id.slice(-9)}` : "尚未创建"}</span>
                    </div>
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-[hsl(var(--muted-foreground))]">关联变更</span>
                      <span className="truncate text-[hsl(var(--foreground))]">{activeTaskCurrent?.runtime_pr_url ? "已创建" : "尚未创建"}</span>
                    </div>
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-[hsl(var(--muted-foreground))]">创建</span>
                      <span className="text-[hsl(var(--foreground))]">{activeTaskCurrent?.created_at ? formatRelativeTime(activeTaskCurrent.created_at) : "现在"}</span>
                    </div>
                    {activeRuntime ? (
                      <div className={`rounded-lg border px-3 py-2 text-[11px] ${getRuntimeLineClass(activeRuntime.kind)}`}>
                        {displayTaskText(activeRuntime.text)}
                      </div>
                    ) : null}
                  </div>
                </div>
              </aside>
            </div>

            {actionError ? (
              <div className="border-t border-[hsl(var(--border))] px-7 py-2 text-xs text-red-500">{actionError}</div>
            ) : null}

            {dialogState.mode === "create" ? (
              <div className="flex shrink-0 items-center justify-between border-t border-[hsl(var(--border))] px-7 py-4">
                <span />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
                    onClick={closeTaskDetail}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-lg bg-[#2563eb] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={isSubmitting}
                    onClick={() => void handleSubmit()}
                  >
                    {isSubmitting ? <Loader2 size={12} className="animate-spin" /> : null}
                    保存
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  )
}

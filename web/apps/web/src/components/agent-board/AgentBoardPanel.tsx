import {
  MarkdownContent,
  apiFetchResponse,
  getSocket,
  sessionsApi,
  useAuthStore,
  useChatStore,
  useSessionStore,
} from "@/agent"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Archive,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Kanban,
  List,
  Loader2,
  Maximize2,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  X,
} from "lucide-react"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation } from "wouter"
import { queryKeys } from "@/lib/query-keys"

const API = "/api/agent-board"

type ProgressLaneKey = "todo" | "running" | "review" | "done" | "archive"
type AssigneeType = "user" | "agent"
type BoardVariant = "columns" | "compact"

interface AgentBoardProjectBoardProject {
  id: number
  name: string
  description: string
  workspace_path: string
  /** 非空表示这是某个对话自己的任务看板：只有主人一个成员，只能派给智能体。 */
  owner_session_id?: string | null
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

interface AgentBoardTextOutput {
  type: "text"
  content: string
}

interface AgentBoardBoardTask {
  id: number
  project_id: number
  title: string
  description: string
  status: ProgressLaneKey
  assignee_type: AssigneeType
  assignee_name: string
  assignee_display_name?: string | null
  assignee_user_id: string | null
  origin_session_id: string | null
  origin_owner_user_id?: string | null
  agent_config_id: number | null
  session_id: string | null
  solution_id: string | null
  biz_role_id: string | null
  session_status?: string
  session_intent?: string
  runtime_description?: string
  runtime_state?: "running" | "success" | "error" | "interrupted" | string
  runtime_err_msg?: string
  outputs?: AgentBoardTextOutput[]
  created_at: string
  updated_at: string
}

interface AgentBoardBoardTaskChangedEvent {
  project_id?: number
  action?: "created" | "updated" | "deleted"
  task?: AgentBoardBoardTask
}


interface TaskRuntimeSummary {
  kind: "idle" | "running" | "success" | "error" | "interrupted"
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


interface ProjectMemberOption {
  user_id: string
  username: string
  display_name?: string | null
}

interface AssigneeOption {
  id: string
  name: string
  label?: string
  type: AssigneeType
  agentConfigId?: number
  userId?: string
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
  { key: "running", title: "进行中", statuses: ["running"] },
  { key: "review", title: "待确认", statuses: ["review"] },
  { key: "done", title: "已完成", statuses: ["done"] },
  { key: "archive", title: "已归档", statuses: ["archive"] },
]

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
  running: "bg-[hsl(var(--swf-warning-soft))]",
  review: "bg-[hsl(var(--card))]",
  done: "bg-[hsl(var(--card))]",
  archive: "bg-muted",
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

function displayAssigneeName(name: string, neutral = false): string {
  // 「开发智能体」是软件工厂的说法。合同审阅、公文撰写这些对话里派出去的是同一个
  // 智能体，叫它"开发"会让人以为选错了东西。
  if (name === "default" || name === "默认智能体") return neutral ? "智能体" : "开发智能体"
  return name
}

// 卡片上展示 assignee：用户任务优先显示 display_name（可中文），否则回退到
// assignee_name(username)；智能体任务走 displayAssigneeName 的角色名映射。
function taskAssigneeLabel(task: AgentBoardBoardTask, neutral = false): string {
  if (task.assignee_type === "user" && task.assignee_display_name?.trim()) {
    return task.assignee_display_name.trim()
  }
  return displayAssigneeName(task.assignee_name, neutral)
}

// 卡片标题优先展示智能体意图（session:updated 推送 + 列表接口的 session_intent），
// 没有意图时回退到任务标题
function taskDisplayTitle(task: AgentBoardBoardTask) {
  return task.session_intent?.trim() || task.title
}

function buildTaskChatDraft(task: AgentBoardBoardTask): string {
  const lines = [`请处理看板任务 #${task.id}：${task.title.trim()}`]
  const description = task.description.trim()
  if (description) {
    lines.push("", "任务内容：", description)
  }
  return lines.join("\n")
}

function getTaskTextOutputs(task: AgentBoardBoardTask | null | undefined) {
  return task?.outputs?.filter((output): output is AgentBoardTextOutput => output.type === "text") ?? []
}

function displayTaskText(text: string) {
  if (!text) return text
  return text
    .replace(/本任务用于验证默认智能体配置已映射到\s+app-dev\/default。?/g, "本任务用于验证应用功能是否符合需求。")
    .replace(/读取看板技能文档/g, "读取项目任务说明")
    .replace(/克隆仓库到子目录/g, "准备项目目录")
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

function EmptyTaskGuidance({
  compact = false,
  neutral = false,
}: {
  compact?: boolean
  // 普通对话不是软件项目，"看板开发""提交变更"这些引导在合同审阅、公文撰写里
  // 是无关指令。
  neutral?: boolean
}) {
  return (
    <div
      className={`rounded-[8px] border border-dashed border-border bg-muted px-4 text-left text-[13px] leading-6 text-foreground ${
        compact ? "py-7" : "py-5"
      }`}
    >
      <div className="text-[15px] font-semibold text-foreground">当前没有后台任务</div>
      <div className="mt-2">
        {neutral
          ? "可以把能独立做完的事交给后台智能体，进度会显示在这里，你继续聊别的。"
          : "可以在对话里告诉智能体进行看板开发，智能体会根据项目需求拆分任务并在这里跟踪进度。"}
      </div>
      <div className="mt-3 rounded-[8px] border border-border bg-[hsl(var(--card)/0.7)] px-3 py-2.5 text-[13px] font-medium leading-6 text-foreground">
        {neutral
          ? "示例：把这份合同的付款条款逐条核对一遍，产出一份要点清单，做完告诉我。"
          : "示例：请根据当前项目需求进行看板开发，先拆分任务，再安排智能体并行实现、修复问题并提交变更。"}
      </div>
    </div>
  )
}

function EmptyBoardGuidance() {
  return (
    <div className="pointer-events-none absolute inset-x-6 top-16 z-10">
      <div className="mx-auto max-w-3xl rounded-[12px] border border-border bg-[hsl(var(--card)/0.92)] px-6 py-5 text-left backdrop-blur">
        <div className="text-base font-semibold text-foreground">当前没有看板任务</div>
        <p className="mt-2 text-sm leading-6 text-foreground">
          可以在对话里告诉智能体进行看板开发，智能体会根据项目需求拆分任务并在这里跟踪进度。
        </p>
        <div className="mt-4 rounded-[8px] border border-border bg-muted px-4 py-3 text-sm font-medium leading-6 text-foreground">
          示例：请根据当前项目需求进行看板开发，先拆分任务，再安排智能体并行实现、修复问题并提交变更。
        </div>
      </div>
    </div>
  )
}

function EmptyColumnPlaceholder() {
  return (
    <div className="rounded-[8px] border border-dashed border-[hsl(var(--border))] px-3 py-5 text-center text-xs text-[hsl(var(--muted-foreground))]/65">
      无任务
    </div>
  )
}

// 彩色只表达两件事：要人处理（warning）和已完成（success）。
// 其余状态靠中性深浅区分，不再一个状态一个色相。
const PROGRESS_STATUS_PILL_CLASS: Record<string, string> = {
  todo: "bg-muted text-muted-foreground ring-1 ring-border",
  running: "bg-muted text-foreground ring-1 ring-[hsl(var(--swf-border-strong))]",
  review:
    "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-1 ring-[hsl(var(--swf-warning)/0.3)]",
  done: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-1 ring-[hsl(var(--swf-success)/0.3)]",
  archive: "bg-muted text-[hsl(var(--swf-disabled-foreground))] ring-1 ring-border",
}

// 徽标本身已经带各状态的配色，选中态不能再换色（会和状态语义打架），只用不透明度
// 和外圈区分：选中实心清晰，未选中压暗。
const COMPACT_FILTER_SELECTED_CLASS = "opacity-100 ring-offset-1 ring-offset-[hsl(var(--card))]"
const COMPACT_FILTER_IDLE_CLASS = "opacity-55 hover:opacity-100"

const ARCHIVE_STATUS_PILL_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in oklab, hsl(var(--foreground)) 12%, hsl(var(--card)))",
  boxShadow: "0 0 0 1px color-mix(in oklab, hsl(var(--foreground)) 48%, transparent)",
  color: "hsl(var(--foreground))",
}

function getProgressStatusPillStyle(status: ProgressLaneKey): CSSProperties | undefined {
  return status === "archive" ? ARCHIVE_STATUS_PILL_STYLE : undefined
}

const CARD_BORDER_CLASS: Record<ProgressLaneKey, string> = {
  todo: "border-border",
  running: "border-[hsl(var(--swf-border-strong))]",
  review: "border-[hsl(var(--swf-warning)/0.3)]",
  done: "border-[hsl(var(--swf-success)/0.3)]",
  archive: "border-border bg-muted text-[hsl(var(--swf-disabled-foreground))]",
}

// 这三个读取必须走 apiFetchResponse（BladeClient 带 bearer token）。原来的裸 fetch
// 只靠浏览器 cookie，token 用户和 cookie 用户不是同一个人时后端按错的 user_id 处理
// 返回 403/404，而这里又把非 2xx 一律吞成空数组——用户看到的是一块空看板，没有任何
// 报错。
async function fetchAgentConfigs(projectId: string): Promise<AgentBoardAgentConfig[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchBoardTasks(projectId: string): Promise<AgentBoardBoardTask[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) return []
  return resp.json()
}

async function fetchTaskEvents(projectId: string, taskId: number): Promise<AgentBoardTaskEvent[]> {
  const resp = await apiFetchResponse(
    `${API}/projects/${projectId}/board-tasks/${taskId}/events`,
  )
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

function sessionStatusFromChatEnd(status: string | undefined) {
  if (status === "paused") return "waiting_for_input"
  if (status === "interrupted") return "interrupted"
  if (status === "failed") return "failed"
  return "completed"
}

async function fetchProjectMembers(projectId: string): Promise<ProjectMemberOption[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/members`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? (data as ProjectMemberOption[]) : []
}

async function createBoardTask(
  projectId: string,
  payload: {
    title: string
    description: string
    assignee_type: AssigneeType
    assignee_name: string
    assignee_user_id?: string | null
    origin_session_id?: string | null
    agent_config_id?: number | null
  },
): Promise<AgentBoardBoardTask> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

async function startBoardTask(
  projectId: string,
  taskId: number,
): Promise<{ session_id: string }> {
  const resp = await apiFetchResponse(
    `${API}/projects/${projectId}/board-tasks/${taskId}/start`,
    { method: "POST" },
  )
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: "发起任务失败" }))
    throw new Error(body.detail ?? "发起任务失败")
  }
  return resp.json()
}

async function updateBoardTask(
  projectId: string,
  taskId: number,
  payload: Record<string, unknown>,
): Promise<AgentBoardBoardTask> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks/${taskId}`, {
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
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks/${taskId}/comments`, {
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

function getRuntimeLineClass(kind: TaskRuntimeSummary["kind"]) {
  if (kind === "success") return "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
  if (kind === "error") return "border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
  if (kind === "interrupted") return "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]"
  if (kind === "running") return "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]"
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
    return <CircleDashed size={size} className={`${commonClass} text-foreground`} aria-label="Todo" />
  }
  if (status === "running") {
    return <RefreshCw size={size} className={`${commonClass} text-[hsl(var(--swf-warning))]`} aria-label="Running" />
  }
  if (status === "review") {
    return <CircleDot size={size} className={`${commonClass} text-[hsl(var(--swf-warning))]`} aria-label="Review" />
  }
  if (status === "done") {
    return <CircleCheck size={size} className={`${commonClass} text-[hsl(var(--swf-success))]`} aria-label="Done" />
  }
  if (status === "archive") {
    return <Archive size={size} className={`${commonClass} text-muted-foreground`} aria-label="Archive" />
  }
  return null
}

function AssigneeAvatar({ name, type }: { name: string; type: AssigneeType }) {
  if (type === "agent") {
    return (
      <span
        className="inline-flex h-6 w-6 items-center justify-center rounded-[8px] bg-primary text-primary-foreground shadow-[0_0_0_3px_hsl(var(--card))]"
        title={name}
      >
        <Bot size={14} />
      </span>
    )
  }

  return (
    <span className="relative inline-flex h-6 w-6 items-center justify-center" title={name}>
      <span className="grid h-6 w-6 place-items-center rounded-full bg-muted text-[10px] font-medium text-secondary-foreground">
        {getAssigneeInitial(name)}
      </span>
    </span>
  )
}

function getTaskConversationUrl(
  task: AgentBoardBoardTask,
  projectId: string,
  isConversationBoard: boolean,
) {
  if (!task.session_id) return null
  // 专业设计任务打开的是工作台整页（原型 + 演示 + 与设计智能体对话），不是普通
  // 聊天页。在这里就生成对的地址，别指望项目页加载完再二次跳转——那样会先开一个
  // 错的标签页，再弹一个对的。
  // 对话自己的看板不是软件工厂项目，那个号拼不出 `/p/{id}` 的壳（同下面那条注释）。
  if (isEliteDesignSession(task)) {
    return eliteDesignStudioPath(task.session_id, isConversationBoard ? null : projectId)
  }
  // 对话自己的看板没有 `/p/{id}` 这个壳——那个号是任务容器，不是软件工厂项目，
  // 项目列表里查不到，跳过去是一个不存在的页面。任务会话直接按普通对话打开。
  if (isConversationBoard) return `/chat/${task.session_id}`
  return `/p/${projectId}/chat/${task.session_id}`
}

function canCurrentUserStartTask(
  task: AgentBoardBoardTask,
  currentUserId: string | null | undefined,
) {
  if (!currentUserId) return false
  if (task.assignee_type !== "user" || task.status !== "todo" || task.session_id) return false
  return task.assignee_user_id === currentUserId || task.origin_owner_user_id === currentUserId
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
  project: AgentBoardProjectBoardProject | null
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
  const queryClient = useQueryClient()
  const [, navigate] = useLocation()
  const [dialogState, setDialogState] = useState<TaskDialogState | null>(null)
  const [titleInput, setTitleInput] = useState("")
  const [descriptionInput, setDescriptionInput] = useState("")
  // 对话自己的看板只有主人一个成员，服务端直接拒绝指派给人（400）。这里不能还
  // 摆着一套走不通的成员选择——默认就是智能体，成员那一组也不列出来。
  const isConversationBoard = Boolean(project?.owner_session_id)
  const defaultAssigneeType: AssigneeType = isConversationBoard ? "agent" : "user"
  const [assigneeType, setAssigneeType] = useState<AssigneeType>(defaultAssigneeType)
  // 「任务进度」顶上那排状态徽标同时是筛选器：null = 全部。
  const [compactStatusFilter, setCompactStatusFilter] = useState<ProgressLaneKey | null>(null)
  const [selectedHuman, setSelectedHuman] = useState("")
  const [selectedAgentId, setSelectedAgentId] = useState<number | "">("")
  const [statusInput, setStatusInput] = useState<ProgressLaneKey>("todo")
  const [assigneeMenuOpen, setAssigneeMenuOpen] = useState(false)
  const [actionError, setActionError] = useState("")
  const [titleError, setTitleError] = useState(false)
  const [assigneeError, setAssigneeError] = useState(false)
  const [startingTaskId, setStartingTaskId] = useState<number | null>(null)
  const [myTasksOnly, setMyTasksOnly] = useState(false)
  const currentUserId = useAuthStore((s) => s.user?.id)
  const [commentInput, setCommentInput] = useState("")
  const [fullView, setFullView] = useState<"board" | "list">(initialView)
  const [visibleStatuses, setVisibleStatuses] = useState<Set<ProgressLaneKey>>(
    () => new Set(PROGRESS_COLUMNS.map((column) => column.key)),
  )
  const dragTaskIdRef = useRef<number | null>(null)
  const [dragOverColumnKey, setDragOverColumnKey] = useState<string | null>(null)

  const tasksQuery = useQuery({
    queryKey: queryKeys.agentBoard.boardTasks(projectId),
    queryFn: () => fetchBoardTasks(projectId),
    enabled: !!projectId,
  })
  const agentConfigsQuery = useQuery({
    queryKey: ["agent-board", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  // 指派人只能从项目成员里选：``/assignable-users`` 列的是同组织全量花名册，
  // 而服务端对非项目成员的指派直接 400——列出来的人必须是真的能指派的人。
  const projectMembersQuery = useQuery({
    queryKey: ["agent-board", "project-members", projectId],
    queryFn: () => fetchProjectMembers(projectId),
    enabled: !!projectId,
  })
  const tasks = tasksQuery.data ?? []
  const agentConfigs = agentConfigsQuery.data ?? []
  const projectMembers = projectMembersQuery.data ?? []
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
  const myPendingCount = useMemo(
    () =>
      tasks.filter(
        (item) =>
          canCurrentUserStartTask(item, currentUserId),
      ).length,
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
  const activeFilterCount = BOARD_COLUMNS.filter((column) =>
    column.statuses.some((status) => visibleStatuses.has(status)),
  ).length

  const handleStartTask = useCallback(
    async (task: AgentBoardBoardTask) => {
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
    [startingTaskId, projectId, isConversationBoard],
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

  useEffect(() => {
    const socket = getSocket()
    for (const sessionId of taskSessionIds) {
      socket.attachSession(sessionId)
    }
  }, [taskSessionIds])

  const createTaskMutation = useMutation({
    mutationFn: (payload: {
      title: string
      description: string
      assignee_type: AssigneeType
      assignee_name: string
      assignee_user_id?: string | null
      origin_session_id?: string | null
      agent_config_id?: number | null
    }) => createBoardTask(projectId, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
    },
  })

  const updateTaskMutation = useMutation({
    mutationFn: ({ taskId, payload }: { taskId: number; payload: Record<string, unknown> }) =>
      updateBoardTask(projectId, taskId, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
    },
  })

  const addCommentMutation = useMutation({
    mutationFn: ({ taskId, message }: { taskId: number; message: string }) =>
      addBoardTaskComment(projectId, taskId, message),
    onSuccess: (_, variables) => {
      setCommentInput("")
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
      void queryClient.invalidateQueries({
        queryKey: ["agent-board", "board-task-events", projectId, variables.taskId],
      })
    },
  })

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    const projectIdNumber = Number(projectId)
    const queryKey = queryKeys.agentBoard.boardTasks(projectId)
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
    }

    const patchTaskSessionFields = (
      sessionId: string | undefined,
      patch: Pick<AgentBoardBoardTask, "session_intent" | "session_status">,
    ) => {
      if (!sessionId) return
      queryClient.setQueryData<AgentBoardBoardTask[]>(queryKey, (current) => {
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
      const patch: Pick<AgentBoardBoardTask, "session_intent" | "session_status"> = {}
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

    socket.subscribeAgentBoardProject(projectIdNumber)
    const off = socket.onAgentBoardTaskChanged(applyTaskChange)
    const offSessionUpdated = socket.onSessionUpdated(applySessionUpdate)
    socket.on("chat:start", applyChatStart)
    socket.on("chat:end", applyChatEnd)
    return () => {
      off()
      offSessionUpdated()
      socket.off("chat:start", applyChatStart)
      socket.off("chat:end", applyChatEnd)
      socket.unsubscribeAgentBoardProject(projectIdNumber)
    }
  }, [projectId, queryClient])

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
      setActionError("")
      setCommentInput("")
      setDialogState({ mode: "edit", lane: task.status, task })
    },
    [],
  )

  const honoredInitialTaskRef = useRef<number | null>(null)

  useEffect(() => {
    setFullView(initialView)
  }, [initialView])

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

  const handleCardClick = useCallback((task: AgentBoardBoardTask) => {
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
  }, [
    assigneeOptions,
    externalCreate,
    dialogState,
    isConversationBoard,
    openCreateDialog,
  ])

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
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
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
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.boardTasks(projectId) })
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
    projectId,
    queryClient,
    selectedAgentId,
    selectedAssigneeOption,
    descriptionInput,
    selectedHuman,
    statusInput,
    titleInput,
    updateTaskMutation,
  ])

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
  const activeStatus = assigneeType === "user" ? "todo" : statusInput
  const activeAgentTaskLocked =
    dialogState?.mode === "edit" &&
    activeTaskCurrent?.assignee_type === "agent" &&
    (activeTaskCurrent.status === "todo" || activeTaskCurrent.status === "running")
  // 详情只读展示用任务的实时状态（智能体可能在后台推进），而非打开时捕获的 statusInput。
  const displayStatus = activeTaskCurrent?.status ?? activeStatus
  // Compact (right-side) panel is scoped to tasks derived from the active
  // session; the full picture opens via the header icon. When no session is
  // active, fall back to the full set so the panel is never mysteriously empty.
  // mineOnly（「指派给我」tab）：忽略当前会话作用域，显示全项目里指派给我的
  // 全部任务（不限状态/是否已发起）；否则按当前会话衍生过滤。
  const mineActive = mineOnly
  const compactColumns = boardColumns.map((column) => ({
    ...column,
    items: mineActive
      ? column.items.filter((item) => item.assignee_user_id === currentUserId)
      : // 对话自己的看板整块就属于这个对话，不再按来源会话过滤：任务派出去的
        // 任务，origin 是那个子任务会话而不是对话本身，按来源筛会把它藏起来，
        // 而容器又没有「全部任务」可去，用户就再也看不到那条嵌套任务了。
        isConversationBoard
        ? column.items
        : currentSessionId
          ? column.items.filter((item) => item.origin_session_id === currentSessionId)
          : column.items,
  }))
  const compactTasks = compactColumns
    .filter((column) => compactStatusFilter === null || column.key === compactStatusFilter)
    .flatMap((column) =>
      column.items.map((item) => ({
        item,
        runtime: taskRuntimeByTaskId[item.id] ?? null,
      })),
    )
  const compactTotal = compactColumns.reduce(
    (sum, column) => sum + column.items.length,
    0,
  )
  const hasVisibleBoardTask = boardColumns.some((column) => column.items.length > 0)
  const isRouteTaskDetail = Boolean(initialTaskId)

  return (
    <div className="contents">
      {/* externalCreate / externalDialogTaskId：调用方只要那个弹层，不要看板本体
          （比如聊天输入框「+」菜单里直接建任务）。 */}
      {externalDialogTaskId != null || externalCreate ? null : isRouteTaskDetail ? (
        !dialogState ? (
          <div className="grid h-full min-h-0 place-items-center bg-[hsl(var(--card))] text-sm text-[hsl(var(--muted-foreground))]">
            加载任务详情中...
          </div>
        ) : null
      ) : variant === "compact" ? (
        <div className="agent-board-compact flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
          <div className="shrink-0 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-sm font-semibold">{mineActive ? "指派给我" : "任务进度"}</div>
                <div className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                  {mineActive
                    ? `指派给我 ${compactTotal} 个`
                    : currentSessionId
                      ? `本对话衍生的 ${compactTotal} 个任务`
                      : `${compactTotal} 个任务`}
                  {compactStatusFilter === null
                    ? null
                    : ` · 筛选出 ${compactTasks.length} 个`}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => openCreateDialog("todo")}
                  className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-[hsl(var(--border))] px-2 py-1 text-[10.5px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  title="新建任务"
                >
                  <Plus size={12} />
                  新建任务
                </button>
              {/* 对话自己的看板没有「全部任务」可去：`/p/{id}` 是软件工厂的全屏页，
                  不认这块看板，跳过去只会 404。这里本来就已经是它的全部任务。 */}
              {isConversationBoard ? null : (
                <button
                  type="button"
                  onClick={() => navigate(`/p/${projectId}/tasks`)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-[8px] border border-[hsl(var(--border))] px-2 py-1 text-[10.5px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  title="查看项目全部任务"
                >
                  <Maximize2 size={12} />
                  全部任务
                </button>
              )}
              </div>
            </div>
            <div className="mt-3 flex min-h-7 gap-1.5 overflow-x-auto pt-px pb-1">
              <button
                type="button"
                onClick={() => setCompactStatusFilter(null)}
                aria-pressed={compactStatusFilter === null}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-semibold transition-opacity ${PROGRESS_STATUS_PILL_CLASS.todo} ${compactStatusFilter === null ? COMPACT_FILTER_SELECTED_CLASS : COMPACT_FILTER_IDLE_CLASS}`}
              >
                <span>全部</span>
                <span>{compactTotal}</span>
              </button>
              {compactColumns.map((column) => {
                const selected = compactStatusFilter === column.key
                return (
                  <button
                    key={column.key}
                    type="button"
                    // 再点一次取消筛选，不用绕回「全部」。
                    onClick={() => setCompactStatusFilter(selected ? null : column.key)}
                    aria-pressed={selected}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-semibold transition-opacity ${PROGRESS_STATUS_PILL_CLASS[column.key]} ${selected ? COMPACT_FILTER_SELECTED_CLASS : COMPACT_FILTER_IDLE_CLASS}`}
                    style={getProgressStatusPillStyle(column.key)}
                  >
                    <span>{column.title}</span>
                    <span>{column.items.length}</span>
                  </button>
                )
              })}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-3">
            {compactTasks.length === 0 ? (
              compactStatusFilter === null ? (
                <EmptyTaskGuidance compact neutral={isConversationBoard} />
              ) : (
                // 筛出来是空的，不能拿"还没有任务"的引导糊弄——这里有任务，只是不在
                // 这个状态下。
                <div className="grid h-full place-items-center px-6 text-center text-[11px] text-[hsl(var(--muted-foreground))]">
                  这个状态下没有任务
                </div>
              )
            ) : (
              <div className="space-y-2">
                {compactTasks.map(({ item, runtime }) => (
                  <div
                    key={item.id}
                    className="rounded-[8px] border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
                  >
                    <button
                      type="button"
                      className="block w-full rounded-t-lg p-3 text-left transition-colors hover:bg-[hsl(var(--muted))]/35"
                      onClick={() => void handleCardClick(item)}
                    >
                      <div className="flex items-start gap-2">
                        <span className="shrink-0 rounded-[8px] bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                          #{item.id}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="line-clamp-2 text-[12.5px] font-semibold leading-5 text-[hsl(var(--foreground))]">
                            {taskDisplayTitle(item)}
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
                          <AssigneeAvatar name={taskAssigneeLabel(item, isConversationBoard) || "未"} type={item.assignee_type} />
                          <span className="max-w-[120px] truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                            {taskAssigneeLabel(item, isConversationBoard) || "未分配"}
                          </span>
                        </div>
                        {runtime ? (
                          <span className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-[8px] border px-2 py-1 text-[10px] ${getRuntimeLineClass(runtime.kind)}`}>
                            {runtime.kind === "running" ? <Loader2 size={12} className="animate-spin" /> : null}
                            <span className="truncate">{displayTaskText(runtime.text)}</span>
                          </span>
                        ) : item.session_id ? (
                          <span className="inline-flex items-center gap-1 rounded border border-[hsl(var(--border))] px-1.5 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                            <ArrowUpRight size={12} />
                            会话
                          </span>
                        ) : (
                          <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                            {item.assignee_type === "agent" ? "准备中" : "待发起"}
                          </span>
                        )}
                      </div>
                    </button>
                    {item.assignee_type === "user" &&
                    item.assignee_user_id === currentUserId &&
                    !item.session_id &&
                    item.status === "todo" ? (
                      <div className="flex justify-end border-t border-[hsl(var(--border))] px-3 py-2">
                        <button
                          type="button"
                          disabled={startingTaskId != null}
                          onClick={() => void handleStartTask(item)}
                          className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                          title="这个任务指派给了你，点击发起会话开始处理"
                        >
                          {startingTaskId === item.id ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : (
                            <ArrowUpRight size={12} />
                          )}
                          <span>{startingTaskId === item.id ? "启动中" : "开始"}</span>
                        </button>
                      </div>
                    ) : null}
                  </div>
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
              : "flex h-[calc(100vh-180px)] min-h-0 flex-col overflow-hidden rounded-[12px] border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
          }
        >
          {hideHeader ? null : (
          <div className="flex h-12 shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-4">
            {hideViewToggle ? null : (
              <div className="inline-flex rounded-[8px] bg-[hsl(var(--muted))] p-0.5">
                <button
                  type="button"
                  className={`inline-flex h-7 items-center gap-1.5 rounded-[8px] px-3 text-xs font-medium ${
                    fullView === "board"
                      ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                  }`}
                  onClick={() => updateFullView("board")}
                >
                  <Kanban size={14} />
                  看板
                </button>
                <button
                  type="button"
                  className={`inline-flex h-7 items-center gap-1.5 rounded-[8px] px-3 text-xs font-medium ${
                    fullView === "list"
                      ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                  }`}
                  onClick={() => updateFullView("list")}
                >
                  <List size={14} />
                  列表
                </button>
              </div>
            )}
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {filteredTasks.length} / {tasks.length} 个任务
            </span>
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => setMyTasksOnly((v) => !v)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[8px] border px-3 text-xs transition-colors ${
                myTasksOnly
                  ? "border-border bg-muted text-foreground"
                  : "border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
              title="只看指派给我的任务"
            >
              我的待办
              {myPendingCount > 0 ? (
                <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground">
                  {myPendingCount}
                </span>
              ) : null}
            </button>
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[hsl(var(--border))] px-3 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  title="筛选"
                >
                  <SlidersHorizontal size={14} />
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
                      className="flex cursor-pointer items-center gap-2 rounded-[8px] px-2 py-1.5 text-xs hover:bg-[hsl(var(--muted))]"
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
                        className={`inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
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
          )}

          {fullView === "list" ? (
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-[18px] font-semibold tracking-normal text-[hsl(var(--foreground))]">
                      任务进度
                    </h2>
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      {filteredTasks.length} 个任务
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {boardColumns.map((column) => (
                      <span
                        key={column.key}
                        className={`inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11px] font-semibold ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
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
                  {(listChronological
                    ? [...filteredTasks].sort(
                        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
                      )
                    : boardColumns.flatMap((column) => column.items)
                  ).map((item) => {
                      const runtime = taskRuntimeByTaskId[item.id] ?? null
                      return (
                        <tr key={item.id} className="bg-[hsl(var(--card))] hover:bg-[hsl(var(--muted))]/45">
                          <td className="border-b border-[hsl(var(--border))] px-5 py-3.5 align-top">
                            <button type="button" className="w-full text-left" onClick={() => void handleCardClick(item)}>
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="shrink-0 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10.5px] text-[hsl(var(--muted-foreground))]">
                                  #{item.id}
                                </span>
                                <span className="truncate text-[13px] font-medium text-[hsl(var(--foreground))]">{taskDisplayTitle(item)}</span>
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
                              className={`inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-[11px] font-medium ${PROGRESS_STATUS_PILL_CLASS[item.status]}`}
                              style={getProgressStatusPillStyle(item.status)}
                            >
                              <StatusFlowIcon status={item.status} size={12} />
                              {PROGRESS_STATUS_LABEL[item.status]}
                            </span>
                          </td>
                          <td className="border-b border-[hsl(var(--border))] px-3 py-3.5 align-top">
                            <div className="flex min-w-0 items-center gap-2">
                              <AssigneeAvatar name={taskAssigneeLabel(item, isConversationBoard) || "未"} type={item.assignee_type} />
                              <span className="truncate text-[12px] text-[hsl(var(--muted-foreground))]">
                                {taskAssigneeLabel(item, isConversationBoard) || "未分配"}
                              </span>
                            </div>
                          </td>
                          <td className="border-b border-[hsl(var(--border))] px-3 py-3.5 align-top">
                            <div className="flex justify-end gap-1.5">
                              {runtime ? (
                                <span className={`inline-flex max-w-full items-center gap-1 rounded-[8px] border px-2 py-1 text-[11px] ${getRuntimeLineClass(runtime.kind)}`}>
                                  {runtime.kind === "running" ? <Loader2 size={12} className="animate-spin" /> : null}
                                  <span className="truncate">{displayTaskText(runtime.text)}</span>
                                </span>
                              ) : (
                                <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                                  不活跃
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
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
                  if (task?.assignee_type === "agent") return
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
                      className="ml-auto grid h-6 w-6 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={() => {
                        if (column.createStatus) openCreateDialog(column.createStatus)
                      }}
                      title="创建任务"
                    >
                      <Plus size={16} />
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
                          draggable={item.assignee_type === "user"}
                          onDragStart={() => {
                            if (item.assignee_type === "user") dragTaskIdRef.current = item.id
                          }}
                          onDragEnd={() => { dragTaskIdRef.current = null; setDragOverColumnKey(null) }}
                          className="flex w-full cursor-grab items-center gap-2 rounded-[8px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-xs active:cursor-grabbing"
                        >
                          <span className="shrink-0 font-mono text-[10.5px] text-[hsl(var(--muted-foreground))]">#{item.id}</span>
                          <span className="min-w-0 flex-1 truncate text-[12px] text-[hsl(var(--muted-foreground))]">{taskDisplayTitle(item)}</span>
                        </div>
                      )
                    }
                    const runtime = taskRuntimeByTaskId[item.id] ?? null
                    return (
                      <div
                        key={item.id}
                        draggable={item.assignee_type === "user"}
                        onDragStart={() => {
                          if (item.assignee_type === "user") dragTaskIdRef.current = item.id
                        }}
                        onDragEnd={() => {
                          dragTaskIdRef.current = null
                          setDragOverColumnKey(null)
                        }}
                        className={`group w-full cursor-grab rounded-[8px] border bg-[hsl(var(--card))] px-3 py-3 text-left text-xs transition hover: active:cursor-grabbing ${CARD_BORDER_CLASS[item.status]}`}
                      >
                        <div className="flex items-start gap-2">
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left text-[13px] leading-snug text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))]"
                            onClick={() => void handleCardClick(item)}
                          >
                            {taskDisplayTitle(item)}
                          </button>
                          <span className="shrink-0 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10.5px] text-[hsl(var(--muted-foreground))]">
                            #{item.id}
                          </span>
                        </div>
                        <div className="mt-2.5 flex items-center gap-1.5">
                          <AssigneeAvatar name={taskAssigneeLabel(item, isConversationBoard) || "未"} type={item.assignee_type} />
                          <span className="min-w-0 truncate text-[11.5px] text-[hsl(var(--muted-foreground))]">
                            {taskAssigneeLabel(item, isConversationBoard) || "未分配"}
                          </span>
                        </div>
                        {runtime ? (
                          <div
                            className={`mt-2.5 flex items-center gap-1.5 rounded-[6px] border px-2 py-1.5 text-[11px] ${getRuntimeLineClass(runtime.kind)}`}
                          >
                            {runtime.kind === "running" ? <Loader2 size={12} className="animate-spin" /> : null}
                            <span className="truncate">{displayTaskText(runtime.text)}</span>
                          </div>
                        ) : item.assignee_type === "agent" ? (
                          <div className="mt-2.5 rounded-[6px] border border-border bg-muted px-2 py-1.5 text-[11px] text-foreground">
                            分配给智能体后自动开始
                          </div>
                        ) : null}
                        <div className="mt-2.5 flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                            {item.session_id || (item.assignee_type === "agent" ? "智能体任务准备中" : "待人工处理")}
                          </span>
                          {item.session_id ? (
                            <a
                              href={getTaskConversationUrl(item, projectId, isConversationBoard)!}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-[hsl(var(--border))] px-2 py-1 text-[10.5px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                              onClick={(event) => event.stopPropagation()}
                              title="这是任务卡片上的后台对话，会在对话页中展示"
                            >
                              <ArrowUpRight size={10} />
                              <span>卡片后台对话</span>
                            </a>
                          ) : startingTaskId === item.id ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                              <Loader2 size={12} className="animate-spin" />
                              <span>启动中</span>
                            </span>
                          ) : canCurrentUserStartTask(item, currentUserId) ? (
                            <button
                              type="button"
                              disabled={startingTaskId != null}
                              onClick={(event) => {
                                event.stopPropagation()
                                void handleStartTask(item)
                              }}
                              className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-border bg-muted px-2 py-1 text-[10.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                              title="这个任务指派给了你，点击发起会话开始处理"
                            >
                              <ArrowUpRight size={10} />
                              <span>开始</span>
                            </button>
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
          data-mobile-panel="task-dialog"
          className={
            isRouteTaskDetail
              ? "flex h-full min-h-0 bg-[hsl(var(--card))]"
              : "agent-board-task-dialog-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/35 px-6 py-8"
          }
        >
          <div
            className={
              isRouteTaskDetail
                ? "flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--card))]"
                : "agent-board-task-dialog flex h-[min(780px,calc(100vh-64px))] w-full max-w-[1240px] flex-col overflow-hidden rounded-[16px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
            }
          >
            <div className="agent-board-task-dialog-header flex h-12 shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-7">
              {isRouteTaskDetail ? (
                <button
                  type="button"
                  className="mr-1 inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-xs font-medium text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  onClick={closeTaskDetail}
                  title="返回任务进度"
                >
                  <ArrowLeft size={16} />
                  返回任务进度
                </button>
              ) : null}
              <span className="truncate text-xs text-[hsl(var(--muted-foreground))]">
                {getProjectDisplayName(project)}
              </span>
              <span className="text-[hsl(var(--muted-foreground))]">/</span>
              <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                {activeTaskCurrent ? `#${activeTaskCurrent.id}` : "新建"}
              </span>
              <div className="flex-1" />
              {!isRouteTaskDetail ? (
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                  onClick={closeTaskDetail}
                  title="关闭"
                >
                  <X size={18} />
                </button>
              ) : null}
            </div>

            <div className="agent-board-task-dialog-body flex min-h-0 flex-1">
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="agent-board-task-main min-h-0 flex-1 overflow-y-auto px-8 py-7">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-xs font-medium ${PROGRESS_STATUS_PILL_CLASS[activeStatus]}`}
                      style={getProgressStatusPillStyle(activeStatus)}
                    >
                      <StatusFlowIcon status={activeStatus} size={14} />
                      {PROGRESS_STATUS_LABEL[activeStatus]}
                    </span>
                    {activeTaskIsRunning ? (
                      <span className="rounded-[8px] border border-border bg-muted px-2 py-1 text-[11px] font-medium text-foreground">
                        智能体执行中
                      </span>
                    ) : null}
                  </div>

                  {dialogState.mode === "create" ? (
                    <textarea
                      value={titleInput}
                      onChange={(event) => {
                        setTitleInput(event.target.value)
                        if (event.target.value.trim()) setTitleError(false)
                      }}
                      placeholder="任务标题"
                      rows={2}
                      className={`agent-board-task-title mt-4 min-h-[58px] w-full resize-none border-0 bg-transparent px-0 py-0 text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] ${titleError ? "rounded-md ring-1 ring-[hsl(var(--primary))] ring-offset-1 ring-offset-card" : ""}`}
                    />
                  ) : (
                    <div className="agent-board-task-title mt-4 text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-[hsl(var(--foreground))]">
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
                        <div className="min-w-0 flex-1 rounded-[8px] border border-[hsl(var(--border))] bg-card px-4 py-3">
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

                    {activeTaskReportText || activeTaskTextOutputs.length > 0 || activeProcessEvents.length > 0 ? (
                      <div className="flex gap-3">
                        <div className="mt-1">
                          <AssigneeAvatar name={activeAssigneeName} type="agent" />
                        </div>
                      <div className="min-w-0 flex-1 rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] px-4 py-3">
                        <div className="mb-2 flex items-center gap-2">
                          <span className="h-2 w-2 rounded-full bg-[hsl(var(--swf-success))]" />
                          <span className="text-[12.5px] font-semibold text-[hsl(var(--swf-success))]">
                            智能体 · {activeTaskIsRunning ? "执行中" : "本轮完成"}
                          </span>
                          <span className="text-[11px] text-[hsl(var(--swf-success))]">
                            {activeTaskCompletionEvent?.created_at ? formatRelativeTime(activeTaskCompletionEvent.created_at) : ""}
                          </span>
                        </div>
                        <div className="whitespace-pre-wrap text-[13px] leading-6 text-[hsl(var(--swf-success))]">
                          {displayTaskText(activeTaskReportText || activeRuntime?.text || "智能体已生成任务交付物。")}
                        </div>
                        {activeTaskTextOutputs.length > 0 ? (
                          <div className="mt-3 space-y-2">
                            {activeTaskTextOutputs.map((output, index) => (
                              <div
                                key={`${index}:${output.content}`}
                                className="whitespace-pre-wrap rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-card px-3 py-2.5 text-[13px] leading-6 text-[hsl(var(--swf-success))]"
                              >
                                {displayTaskText(output.content)}
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {activeProcessEvents.length > 0 ? (
                          <div className="mt-3 overflow-hidden rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-card">
                            <div className="flex items-center gap-2 border-b border-[hsl(var(--swf-success)/0.3)] px-3 py-2">
                              <ChevronDown size={14} className="text-[hsl(var(--swf-success))]" />
                              <span className="text-[11.5px] text-[hsl(var(--swf-success))]">执行过程</span>
                              <span className="font-mono text-[10.5px] text-[hsl(var(--swf-success))]">
                                {activeProcessEvents.length} 步处理过程
                              </span>
                              <span className="ml-auto text-[10.5px] text-[hsl(var(--swf-success))]">展开</span>
                            </div>
                            <div className="max-h-32 overflow-y-auto bg-card px-3 py-2 dark:bg-transparent">
                              {activeProcessEvents.slice(0, 6).map((event, index) => {
                                const isLast = index === Math.min(activeProcessEvents.length, 6) - 1
                                return (
                                  <div key={event.id} className="relative flex gap-2 pb-2 last:pb-0">
                                    {!isLast ? (
                                      <span className="absolute left-[4px] top-[11px] bottom-[-2px] w-px bg-[hsl(var(--swf-success-soft))]" />
                                    ) : null}
                                    <span className={`relative z-10 mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${event.kind === "submit_result" ? "bg-[hsl(var(--swf-success))]" : "bg-[hsl(var(--swf-success-soft))]"}`} />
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
                          {activeTaskConversationUrl ? (
                            <a
                              href={activeTaskConversationUrl}
                              target="_blank"
                              rel="noreferrer"
                              onClick={dismissDialogForConversation}
                              className="inline-flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--swf-success)/0.3)] bg-card px-3 py-1.5 text-xs font-medium text-[hsl(var(--swf-success))]"
                              title="这是任务卡片上的后台对话，会在对话页中展示"
                            >
                              <ArrowUpRight size={12} />
                              卡片后台对话
                            </a>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    ) : activeTaskEvents.length === 0 ? (
                      <div className="rounded-[8px] border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-4 py-8 text-center text-xs text-[hsl(var(--muted-foreground))]">
                        暂无活动记录
                      </div>
                    ) : null}
                  </div>
                </div>

                {dialogState.mode === "edit" ? (
                  <div className="agent-board-task-comment shrink-0 border-t border-[hsl(var(--border))] px-8 py-3">
                    <div className="rounded-[12px] border border-[hsl(var(--border))] bg-card px-3 py-2">
                      <textarea
                        value={commentInput}
                        onChange={(event) => setCommentInput(event.target.value)}
                        placeholder="留下评审意见..."
                        disabled={addCommentMutation.isPending}
                        rows={1}
                        className="h-8 w-full resize-none border-0 bg-transparent px-1 py-0 text-sm outline-none placeholder:text-[hsl(var(--muted-foreground))] disabled:cursor-not-allowed disabled:opacity-60"
                      />
                      <div className="mt-1.5 flex items-center justify-between gap-3">
                        <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
                          评审意见会保存在看板；需要返工时请明确发起返工
                        </span>
                        <button
                          type="button"
                          disabled={addCommentMutation.isPending || !commentInput.trim()}
                          className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-60"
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

              <aside className="agent-board-task-aside flex w-[296px] shrink-0 flex-col gap-5 overflow-y-auto border-l border-[hsl(var(--border))] bg-card px-5 py-6">
                <div>
                  <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[hsl(var(--muted-foreground))]">状态</div>
                  {dialogState.mode === "create" ? (
                    <div className="flex h-10 w-full items-center gap-2 rounded-[8px] border border-[hsl(var(--border))] bg-card px-3 text-sm text-[hsl(var(--foreground))]">
                      <StatusFlowIcon status="todo" size={16} />
                      <span>{PROGRESS_STATUS_LABEL.todo}</span>
                    </div>
                  ) : (
                    <div className="flex h-10 w-full items-center gap-2 rounded-[8px] border border-[hsl(var(--border))] bg-card px-3 text-sm text-[hsl(var(--foreground))]">
                      <StatusFlowIcon status={displayStatus} size={16} />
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
                        disabled={activeAgentTaskLocked}
                        className={`flex h-[62px] w-full items-center gap-3 rounded-[8px] border bg-muted px-3 text-left disabled:cursor-not-allowed disabled:opacity-65 ${assigneeError ? "border-[hsl(var(--primary))] ring-1 ring-[hsl(var(--primary))] ring-offset-1 ring-offset-card" : "border-border"}`}
                      >
                        <AssigneeAvatar name={activeAssigneeName} type={assigneeType} />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-[hsl(var(--foreground))]">{activeAssigneeName}</span>
                        {assigneeType === "agent" ? (
                          <span className="rounded-[8px] border border-border bg-card px-1.5 py-0.5 text-[10px] font-semibold text-foreground">
                            自动执行
                          </span>
                        ) : null}
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="max-h-[320px] w-64 overflow-y-auto p-1">
                      {isConversationBoard ? null : (
                        <div className="px-2 py-1 text-[10px] text-[hsl(var(--muted-foreground))]">成员</div>
                      )}
                      {(isConversationBoard ? [] : assigneeOptions)
                        .filter((item) => item.type === "user")
                        .map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--muted))]"
                            onClick={() => {
                              setAssigneeType("user")
                              setSelectedHuman(option.name)
                              setAssigneeError(false)
                              setSelectedAgentId("")
                              setStatusInput("todo")
                              setAssigneeMenuOpen(false)
                            }}
                          >
                            <AssigneeAvatar name={option.label || option.name} type={option.type} />
                            <span>{option.label || option.name}</span>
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
                              setAssigneeError(false)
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
                      <span className="inline-flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--border))] bg-card px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <span className="h-2 w-2 rounded-[6px] bg-primary" />
                        范围 <b className="font-medium text-[hsl(var(--foreground))]">{activeScopeLabel}</b>
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--border))] bg-card px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <span className="h-2 w-2 rounded-[6px] bg-[hsl(var(--swf-warning))]" />
                        进度 <b className="font-medium text-[hsl(var(--foreground))]">{PROGRESS_STATUS_DISPLAY[activeTaskCurrent.status]}</b>
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-[8px] border border-[hsl(var(--border))] bg-card px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        <span className="h-2 w-2 rounded-[6px] bg-primary" />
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
                      <span className="text-[hsl(var(--muted-foreground))]">创建</span>
                      <span className="text-[hsl(var(--foreground))]">{activeTaskCurrent?.created_at ? formatRelativeTime(activeTaskCurrent.created_at) : "现在"}</span>
                    </div>
                    {activeRuntime ? (
                      <div className={`rounded-[8px] border px-3 py-2 text-[11px] ${getRuntimeLineClass(activeRuntime.kind)}`}>
                        {displayTaskText(activeRuntime.text)}
                      </div>
                    ) : null}
                  </div>
                </div>
              </aside>
            </div>

            {actionError ? (
              <div className="agent-board-task-error border-t border-[hsl(var(--border))] px-7 py-2 text-xs text-[hsl(var(--swf-danger))]">{actionError}</div>
            ) : null}

            {dialogState.mode === "edit" &&
            activeTaskCurrent?.assignee_type === "agent" &&
            activeTaskCurrent.status === "review" ? (
              <div className="agent-board-task-footer flex shrink-0 items-center justify-between border-t border-[hsl(var(--border))] px-7 py-4">
                <span className="text-xs text-[hsl(var(--muted-foreground))]">
                  请检查交付结果；确认后任务将进入已完成。
                </span>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-[8px] bg-[hsl(var(--swf-success))] px-4 py-2 text-xs font-semibold text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-success)/0.85)] disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={updateTaskMutation.isPending}
                  onClick={() => void handleAcceptTask()}
                >
                  {updateTaskMutation.isPending ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <CircleCheck size={14} />
                  )}
                  确认完成
                </button>
              </div>
            ) : dialogState.mode === "create" ? (
              <div className="agent-board-task-footer flex shrink-0 items-center justify-between border-t border-[hsl(var(--border))] px-7 py-4">
                <span />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="rounded-[8px] border border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
                    onClick={closeTaskDetail}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-[8px] bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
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
    </div>
  )
}

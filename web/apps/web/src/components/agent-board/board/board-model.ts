import type { ChatMessage } from "@/agent"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import type { CSSProperties } from "react"
import type {
  BoardAssigneeType,
  BoardTask,
  BoardTaskStatus,
  BoardTaskTextOutput,
} from "../api/types"

export type BoardVariant = "columns" | "compact"

export interface BoardProject {
  id: number
  name: string
  description: string
  workspace_path: string
  owner_session_id?: string | null
  user_id?: string
}

export interface TaskRuntimeSummary {
  kind: "idle" | "running" | "success" | "error" | "interrupted"
  text: string
}

export interface AssigneeOption {
  id: string
  name: string
  label?: string
  type: BoardAssigneeType
  agentConfigId?: number
  userId?: string
}

export interface TaskDialogState {
  mode: "create" | "edit"
  lane: BoardTaskStatus
  task: BoardTask | null
}

export interface BoardColumn {
  key: BoardTaskStatus
  title: string
  createStatus?: BoardTaskStatus
  statuses: BoardTaskStatus[]
}

export interface BoardColumnWithItems extends BoardColumn {
  items: BoardTask[]
}

export const BOARD_COLUMNS: BoardColumn[] = [
  { key: "todo", title: "待办", createStatus: "todo", statuses: ["todo"] },
  { key: "running", title: "进行中", statuses: ["running"] },
  { key: "ended", title: "已结束", statuses: ["ended"] },
  { key: "archive", title: "已归档", statuses: ["archive"] },
]

export const PROGRESS_COLUMNS = BOARD_COLUMNS

export function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
}

export function getProjectDisplayName(project: BoardProject | null) {
  const rawName = normalizeText(project?.name)
  if (!rawName) return "当前项目"
  const head = rawName.split(/[：:]/)[0]?.trim() || rawName
  const cleaned = head
    .replace(/[-_]?UI[-_]?\d+/i, "")
    .replace(/[：:\-_\s]+$/g, "")
    .trim()
  return cleaned || head
}

export function extractTurnText(blocks: Array<{ type: string; content: unknown }>): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => {
      if (typeof block.content === "string") return block.content
      return ""
    })
    .join("\n")
    .trim()
}

export const PROGRESS_COLUMN_BG_CLASS: Record<string, string> = {
  todo: "bg-card",
  running: "bg-[hsl(var(--swf-warning-soft))]",
  ended: "bg-card",
  archive: "bg-muted",
}

export const PROGRESS_STATUS_LABEL: Record<BoardTaskStatus, string> = {
  todo: "待办",
  running: "进行中",
  ended: "已结束",
  archive: "已归档",
}

export const PROGRESS_STATUS_DISPLAY = PROGRESS_STATUS_LABEL

export function displayAssigneeName(name: string, neutral = false): string {
  if (name === "default" || name === "默认智能体") return neutral ? "智能体" : "开发智能体"
  return name
}

export function taskAssigneeLabel(task: BoardTask, neutral = false): string {
  if (task.assignee_type === "user" && task.assignee_display_name?.trim()) {
    return task.assignee_display_name.trim()
  }
  return displayAssigneeName(task.assignee_name, neutral)
}

export function taskDisplayTitle(task: BoardTask) {
  return task.session_intent?.trim() || task.title
}

export function getTaskTextOutputs(task: BoardTask | null | undefined) {
  return task?.outputs?.filter((output): output is BoardTaskTextOutput => output.type === "text") ?? []
}

export function displayTaskText(text: string) {
  if (!text) return text
  return text
    .replace(/本任务用于验证默认智能体配置已映射到\s+app-dev\/default。?/g, "本任务用于验证应用功能是否符合需求。")
    .replace(/读取看板技能文档/g, "读取项目任务说明")
    .replace(/克隆仓库到子目录/g, "准备项目目录")
    .replace(/代码仓库\s+仓库/g, "代码仓库")
    .replace(/创建\s+变更记录/g, "提交变更记录")
    .replace(/通过\s+变更\s+交付/g, "通过变更交付")
    .replace(/填写\s+变更\s+链接/g, "关联变更记录")
    .replace(/\btodo\b/g, "待办")
    .replace(/\brunning\b/g, "进行中")
    .replace(/\bended\b/g, "已结束")
    .replace(/返工/g, "继续追问")
    .replace(/\bapp-dev\/default\b/g, "默认开发智能体")
}

export const PROGRESS_STATUS_PILL_CLASS: Record<string, string> = {
  todo: "bg-muted text-muted-foreground ring-1 ring-border",
  running: "bg-muted text-foreground ring-1 ring-[hsl(var(--swf-border-strong))]",
  ended: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-1 ring-[hsl(var(--swf-success)/0.3)]",
  archive: "bg-muted text-[hsl(var(--swf-disabled-foreground))] ring-1 ring-border",
}

export const COMPACT_FILTER_SELECTED_CLASS = "opacity-100 ring-offset-1 ring-offset-card"
export const COMPACT_FILTER_IDLE_CLASS = "opacity-55 hover:opacity-100"

const ARCHIVE_STATUS_PILL_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in oklab, hsl(var(--foreground)) 12%, hsl(var(--card)))",
  boxShadow: "0 0 0 1px color-mix(in oklab, hsl(var(--foreground)) 48%, transparent)",
  color: "hsl(var(--foreground))",
}

export function getProgressStatusPillStyle(status: BoardTaskStatus): CSSProperties | undefined {
  return status === "archive" ? ARCHIVE_STATUS_PILL_STYLE : undefined
}

export const CARD_BORDER_CLASS: Record<BoardTaskStatus, string> = {
  todo: "border-border",
  running: "border-[hsl(var(--swf-border-strong))]",
  ended: "border-[hsl(var(--swf-success)/0.3)]",
  archive: "border-border bg-muted text-[hsl(var(--swf-disabled-foreground))]",
}

type ChatMessages = ChatMessage[]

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

export function taskChanges(task: BoardTask | null) {
  const data = parseRecord(task?.execution_json)
  const dirty = Boolean(getStringField(data, "uncommitted_status"))
  const commits = typeof data?.commit_count === "number" ? data.commit_count : 0
  return {
    branch: getStringField(data, "branch"),
    diffstat: getStringField(data, "diffstat"),
    directory: getStringField(data, "worktree_root"),
    dirty,
    commits,
    summary: [
      commits > 0 ? `${commits} 个提交` : "",
      dirty ? "有未提交的改动" : "",
    ].filter(Boolean).join(" · "),
  }
}

const END_REASON_LABEL: Record<string, string> = {
  completed: "本轮已结束",
  interrupted: "任务已中断",
  user_stop: "任务已停止",
  cancelled: "任务已取消",
  failed: "执行失败",
  max_turns: "达到执行步数上限",
  missing_result: "本轮没有生成结果",
  context_length_exceeded: "本轮处理的内容超出上限",
  workspace_commit_failed: "未能保存工作目录的改动",
}

export function taskOutcome(task: BoardTask): string {
  if (task.runtime_state === "queued" || (task.status !== "ended" && task.status !== "archive")) return ""
  const text = task.runtime_err_msg?.trim() || task.runtime_description?.trim() || task.end_reason?.trim()
  if (!text) return task.history_unavailable_reason || ""
  const [status, reason] = text.split(" / ", 2)
  return END_REASON_LABEL[reason] ?? END_REASON_LABEL[status] ?? text
}

export function getLatestToolDescription(messages: ChatMessages) {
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

export function getLatestSubmitPayload(messages: ChatMessages) {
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

export function isRunningSessionStatus(status: string | undefined) {
  return status === "running" || status === "streaming"
}

export function sessionStatusFromChatEnd(status: string | undefined) {
  if (status === "paused") return "waiting_for_input"
  if (status === "interrupted") return "interrupted"
  if (status === "failed") return "failed"
  return "completed"
}

export function getAssigneeInitial(name: string) {
  const compact = name.replace(/\s+/g, "")
  if (!compact) return "?"
  if (/[一-龥]/u.test(compact)) return compact.slice(0, 1)
  return compact.slice(0, 1).toUpperCase()
}

export function getRuntimeLineClass(kind: TaskRuntimeSummary["kind"]) {
  if (kind === "success") return "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
  if (kind === "error") return "border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
  if (kind === "interrupted") return "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]"
  if (kind === "running") return "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]"
  return "border-border bg-muted/45 text-muted-foreground"
}

export function formatTaskClock(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

export function formatRelativeTime(value: string) {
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

export function taskScopeLabel(task: BoardTask) {
  const text = `${task.title} ${task.description}`.toLowerCase()
  if (text.includes("ui") || text.includes("前端") || text.includes("页面")) return "frontend"
  if (text.includes("api") || text.includes("后端") || text.includes("数据库")) return "backend"
  if (text.includes("测试") || text.includes("验证")) return "qa"
  if (text.includes("readme") || text.includes("文档")) return "docs"
  return "app"
}

export function getTaskConversationUrl(
  task: BoardTask,
  projectId: string,
  isConversationBoard: boolean,
) {
  if (!task.session_id || task.history_available === false) return null
  if (isEliteDesignSession(task)) {
    return eliteDesignStudioPath(task.session_id, isConversationBoard ? null : projectId)
  }
  if (isConversationBoard) return `/chat/${task.session_id}`
  return `/p/${projectId}/chat/${task.session_id}`
}

export function canCurrentUserStartTask(
  task: BoardTask,
  currentUserId: string | null | undefined,
) {
  if (!currentUserId) return false
  if (task.assignee_type !== "user" || task.status !== "todo" || task.session_id) return false
  return task.assignee_user_id === currentUserId || task.origin_owner_user_id === currentUserId
}

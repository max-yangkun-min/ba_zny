import type { useChatStore } from "@/agent"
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
  /** 非空表示这是某个对话自己的任务看板：只有主人一个成员，只能派给智能体。 */
  owner_session_id?: string | null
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

export const PROGRESS_COLUMNS: Array<{ key: BoardTaskStatus; title: string }> = [
  { key: "todo", title: "待办" },
  { key: "running", title: "进行中" },
  { key: "review", title: "待确认" },
  { key: "done", title: "已完成" },
  { key: "archive", title: "已归档" },
]

export const BOARD_COLUMNS: BoardColumn[] = [
  { key: "todo", title: "待办", createStatus: "todo", statuses: ["todo"] },
  { key: "running", title: "进行中", statuses: ["running"] },
  { key: "review", title: "待确认", statuses: ["review"] },
  { key: "done", title: "已完成", statuses: ["done"] },
  { key: "archive", title: "已归档", statuses: ["archive"] },
]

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
  review: "bg-card",
  done: "bg-card",
  archive: "bg-muted",
}

export const PROGRESS_STATUS_LABEL: Record<BoardTaskStatus, string> = {
  todo: "待办",
  running: "进行中",
  review: "待确认",
  done: "已完成",
  archive: "已归档",
}

export const PROGRESS_STATUS_DISPLAY: Record<BoardTaskStatus, string> = {
  todo: "待办",
  running: "进行中",
  review: "待确认",
  done: "已完成",
  archive: "已归档",
}

export function displayAssigneeName(name: string, neutral = false): string {
  // 「开发智能体」是软件工厂的说法。合同审阅、公文撰写这些对话里派出去的是同一个
  // 智能体，叫它"开发"会让人以为选错了东西。
  if (name === "default" || name === "默认智能体") return neutral ? "智能体" : "开发智能体"
  return name
}

// 卡片上展示 assignee：用户任务优先显示 display_name（可中文），否则回退到
// assignee_name(username)；智能体任务走 displayAssigneeName 的角色名映射。
export function taskAssigneeLabel(task: BoardTask, neutral = false): string {
  if (task.assignee_type === "user" && task.assignee_display_name?.trim()) {
    return task.assignee_display_name.trim()
  }
  return displayAssigneeName(task.assignee_name, neutral)
}

// 卡片标题优先展示智能体意图（session:updated 推送 + 列表接口的 session_intent），
// 没有意图时回退到任务标题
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
    .replace(/\breview\b/g, "待确认")
    .replace(/\btodo\b/g, "待办")
    .replace(/\brunning\b/g, "进行中")
    .replace(/\bdone\b/g, "已完成")
    .replace(/\bapp-dev\/default\b/g, "默认开发智能体")
}

// 彩色只表达两件事：要人处理（warning）和已完成（success）。
// 其余状态靠中性深浅区分，不再一个状态一个色相。
export const PROGRESS_STATUS_PILL_CLASS: Record<string, string> = {
  todo: "bg-muted text-muted-foreground ring-1 ring-border",
  running: "bg-muted text-foreground ring-1 ring-[hsl(var(--swf-border-strong))]",
  review:
    "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-1 ring-[hsl(var(--swf-warning)/0.3)]",
  done: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-1 ring-[hsl(var(--swf-success)/0.3)]",
  archive: "bg-muted text-[hsl(var(--swf-disabled-foreground))] ring-1 ring-border",
}

// 徽标本身已经带各状态的配色，选中态不能再换色（会和状态语义打架），只用不透明度
// 和外圈区分：选中实心清晰，未选中压暗。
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
  review: "border-[hsl(var(--swf-warning)/0.3)]",
  done: "border-[hsl(var(--swf-success)/0.3)]",
  archive: "border-border bg-muted text-[hsl(var(--swf-disabled-foreground))]",
}

type ChatMessages = ReturnType<typeof useChatStore.getState>["messages"][string]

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

export function canCurrentUserStartTask(
  task: BoardTask,
  currentUserId: string | null | undefined,
) {
  if (!currentUserId) return false
  if (task.assignee_type !== "user" || task.status !== "todo" || task.session_id) return false
  return task.assignee_user_id === currentUserId || task.origin_owner_user_id === currentUserId
}

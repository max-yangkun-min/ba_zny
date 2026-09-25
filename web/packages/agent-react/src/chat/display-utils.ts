import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client/internal"
import { formatKbSearchLabel } from "./tool-renderers/kb-search-result"

const TOOL_NAME_ALIASES: Record<string, string> = {
  agent: "Agent",
  ask_user_question: "AskUserQuestion",
  bash: "Bash",
  bg_bash: "BgBash",
  edit: "Edit",
  exit_plan_mode: "ExitPlanMode",
  file_edit: "Edit",
  file_read: "Read",
  file_write: "Write",
  finish_task: "FinishTask",
  glob: "Glob",
  grep: "Grep",
  kb_search: "KbSearch",
  ls: "Ls",
  multi_edit: "MultiEdit",
  read: "Read",
  read_skill: "ReadSkill",
  update_plan: "UpdatePlan",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
  write: "Write",
}

/** System tool Chinese display labels */
const TOOL_DISPLAY_LABELS: Record<string, string> = {
  Bash: "执行命令",
  BgBash: "后台执行命令",
  Read: "读取文件",
  Write: "写入文件",
  Edit: "编辑文件",
  MultiEdit: "编辑文件",
  Ls: "列出目录",
  Glob: "匹配文件",
  Grep: "搜索文本",
  KbSearch: "检索知识库",
  WebSearch: "搜索网页",
  WebFetch: "整理网页内容",
  Agent: "派生子智能体",
  AskUserQuestion: "向用户提问",
  ReadSkill: "读取技能",
  UpdatePlan: "更新任务进度",
  FinishTask: "任务完成",
  ExitPlanMode: "提交计划",
  ListSessions: "列出历史会话",
  GetSessionHistory: "读取会话历史",
}

/** Summary format: "动词 + N + 量词" style, e.g. "读取 4 个技能" */
const TOOL_SUMMARY_TEMPLATES: Record<string, (n: number) => string> = {
  Bash: (n) => `执行 ${n} 条命令`,
  BgBash: (n) => `启动 ${n} 个后台任务`,
  Read: (n) => `读取 ${n} 个文件`,
  Write: (n) => `写入 ${n} 个文件`,
  Edit: (n) => `编辑 ${n} 个文件`,
  MultiEdit: (n) => `编辑 ${n} 个文件`,
  Ls: (n) => `查看 ${n} 个目录`,
  Glob: (n) => `匹配 ${n} 组文件`,
  Grep: (n) => `搜索 ${n} 次文本`,
  KbSearch: (n) => `检索 ${n} 次知识库`,
  WebSearch: (n) => `搜索 ${n} 次网页`,
  WebFetch: (n) => `整理 ${n} 次网页`,
  ReadSkill: (n) => `读取 ${n} 个技能`,
  Agent: (n) => `调用 ${n} 个子智能体`,
}

const OUTPUT_TOOL_ICONS: Record<string, string> = {
  Write: "📄",
  Edit: "📝",
  MultiEdit: "📝",
}

const PRIORITY_FILE_KEYS = [
  "file_path",
  "filePath",
  "output_file",
  "outputFile",
  "output_path",
  "outputPath",
  "path",
  "filepath",
  "target_file",
  "destination",
  "filename",
]


/** 工具调用的状态语气。用语义命名而不是颜色名——颜色由设计令牌决定，见仓库根 DESIGN.md。 */
export type ToolTone = "done" | "running" | "awaiting" | "failed"

export interface ToolSummaryTag {
  key: string
  label: string
  /** file = 产出了文件，action = 执行了一个动作。决定 chip 是否带文件图标。 */
  tone: "file" | "action"
}

const INDIVIDUAL_SUMMARY_TOOL_NAMES = new Set(["Bash", "BgBash"])

function safeParseJson(value: string | null | undefined): unknown {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function getStringArgValue(args: Record<string, unknown> | null, key: string): string {
  const value = args?.[key]
  return typeof value === "string" ? value.trim() : ""
}

function getCommandDescription(args: Record<string, unknown> | null): string {
  return getStringArgValue(args, "description")
}

export function getToolDescription(toolCall: ToolCallInfo): string | null {
  const args = safeParseJson(toolCall.arguments)
  if (!isPlainObject(args)) return null
  return getCommandDescription(args) || null
}

function formatFileName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath
}

/** 技能的入口文件名（registry 认这两个）。 */
const SKILL_ENTRY_FILE_NAMES = new Set(["skill.md", "command.md"])

/** 这些目录名只是容器，不是技能名。 */
const NON_SKILL_DIR_NAMES = new Set([".", "..", ".agent", ".agents", ".claude", "skill_data", "skills"])

/**
 * 技能入口文件的所在目录就是技能名（`.agent/skills/<技能名>/SKILL.md`）。
 * 只显示 "SKILL.md" 用户看不出读的是哪个技能。
 *
 * 改这里必须同步 packages/agent-react/src/components/display-utils.ts 的同名函数。
 */
export function getSkillNameFromFilePath(filePath: string | null | undefined): string | null {
  if (!filePath) return null
  // Windows 原生 daemon 传的是反斜杠路径（C:\\Users\\...\\skills\\<技能名>\\SKILL.md）
  const segments = filePath.split(/[\\/]+/).filter(Boolean)
  const fileName = segments.pop()
  if (!fileName || !SKILL_ENTRY_FILE_NAMES.has(fileName.toLowerCase())) return null
  const dirName = segments.pop()
  if (!dirName || NON_SKILL_DIR_NAMES.has(dirName.toLowerCase())) return null
  return dirName
}

/** 文件的展示名：技能入口文件显示技能名，其余显示文件名。 */
export function formatToolFileName(filePath: string): string {
  return getSkillNameFromFilePath(filePath) ?? formatFileName(filePath)
}

function isInternalStatusFile(filePath: string): boolean {
  const fileName = formatFileName(filePath).toLowerCase()
  return fileName === "phase.json"
}

export function formatToolName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return name

  const stripped =
    trimmed.split(":").pop()?.split("/").pop()?.split(".").pop()?.trim() || trimmed
  const normalized = stripped
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()

  return TOOL_NAME_ALIASES[normalized] ?? stripped
}

/**
 * Returns a context-aware Chinese display label for a tool call.
 * All system tools now have a `description` argument — use it as primary label.
 */
export function getToolDisplayLabel(toolCall: ToolCallInfo): string {
  const normalized = formatToolName(toolCall.name)
  const args = safeParseJson(toolCall.arguments) as Record<string, unknown> | null
  const displayName = toolCall.display_name?.trim() ?? ""
  const baseLabel = displayName || TOOL_DISPLAY_LABELS[normalized] || normalized
  const metaDisplayName = getStringArgValue(args, "_meta_display_name")
  if (metaDisplayName) {
    return metaDisplayName
  }

  const description = getCommandDescription(args)

  if (normalized === "BgBash") {
    return description ? `后台执行：${description}` : "后台执行命令"
  }
  if (normalized === "ReadSkill") {
    const skillName = getStringArgValue(args, "skill") || getStringArgValue(args, "skill_name")
    return skillName ? `${baseLabel}「${skillName}」` : baseLabel
  }
  if (normalized === "Read") {
    // Read 也接受 path 这个旧参数名，两个都要看
    const skillName = getSkillNameFromFilePath(
      getStringArgValue(args, "file_path") || getStringArgValue(args, "path"),
    )
    if (skillName) return `读取技能「${skillName}」`
  }
  if (normalized === "FinishTask") {
    const title = args && typeof args.title === "string" ? args.title : ""
    return title ? `${baseLabel}：${title}` : baseLabel
  }
  if (normalized === "KbSearch") {
    // 折叠卡片直接说结果：「🔍 在《季度报告库》检索到 5 条」；还没返回时先显示检索词。
    const resultLabel = formatKbSearchLabel(toolCall.result)
    if (resultLabel) return resultLabel
    const query = getStringArgValue(args, "query")
    return query ? `${baseLabel}：${query}` : baseLabel
  }

  return description || baseLabel
}

export function getToolTone(status?: ToolCallInfo["status"]): ToolTone {
  if (status === "error" || status === "cancelled") return "failed"
  if (status === "awaiting_answer") return "awaiting"
  if (status === "pending") return "running"
  return "done"
}

export function getToolStatusLabel(status?: ToolCallInfo["status"]): string {
  if (status === "pending") return "运行中"
  if (status === "awaiting_answer") return "等待回答"
  if (status === "error") return "错误"
  if (status === "cancelled") return "已取消"
  return "完成"
}

export function extractToolFilePath(toolCall: ToolCallInfo): string | null {
  return extractToolFilePaths(toolCall)[0] ?? null
}

/** 从文件类工具参数中提取全部可定位的文件路径（按出现顺序去重）。 */
export function extractToolFilePaths(toolCall: ToolCallInfo): string[] {
  const formattedName = formatToolName(toolCall.name)
  const argsValue = safeParseJson(toolCall.arguments)
  if (
    formattedName === "Read" ||
    formattedName === "Write" ||
    formattedName === "Edit" ||
    formattedName === "MultiEdit"
  ) {
    const paths: string[] = []
    const collect = (value: unknown, depth = 0, allowPlainString = false) => {
      if (depth > 4) return
      if (typeof value === "string") {
        const path = value.trim()
        if (path && (allowPlainString || path.includes("/") || path.includes("\\") || /\.[a-z0-9]{1,8}$/i.test(path))) {
          if (!isInternalStatusFile(path) && !paths.includes(path)) paths.push(path)
        }
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) collect(item, depth + 1, allowPlainString)
        return
      }
      if (!isPlainObject(value)) return
      for (const key of PRIORITY_FILE_KEYS) collect(value[key], depth + 1, true)
      // Do not inspect arbitrary content/description values: prose and file
      // contents frequently contain slashes and file-like suffixes.
      for (const [key, nested] of Object.entries(value)) {
        if (!PRIORITY_FILE_KEYS.includes(key) && nested && typeof nested === "object") collect(nested, depth + 1, false)
      }
    }
    collect(argsValue)
    // Unified diff patches may carry several paths in one string argument.
    const collectPatchHeaders = (value: unknown) => {
      if (typeof value === "string") {
        for (const match of value.matchAll(/^\*\*\*\s+(?:Update|Delete|Add) File:\s*(.+)$/gm)) {
          const path = match[1].trim()
          if (path && !isInternalStatusFile(path) && !paths.includes(path)) paths.push(path)
        }
      } else if (Array.isArray(value)) {
        for (const item of value) collectPatchHeaders(item)
      } else if (isPlainObject(value)) {
        for (const [key, nested] of Object.entries(value)) {
          if (key.toLowerCase().includes("patch") || key.toLowerCase().includes("diff")) collectPatchHeaders(nested)
        }
      }
    }
    collectPatchHeaders(argsValue)
    return paths
  }
  return []
}

export function getToolOutputTag(toolCall: ToolCallInfo): ToolSummaryTag | null {
  const toolName = formatToolName(toolCall.name)
  const filePath = extractToolFilePath(toolCall)
  const icon = OUTPUT_TOOL_ICONS[toolName]

  if (!icon || !filePath) return null

  return {
    key: `${toolCall.id}-${filePath}`,
    label: `${icon} ${filePath.split("/").pop() ?? filePath}`,
    tone: "file",
  }
}

export function isSuccessfulToolCall(toolCall: ToolCallInfo): boolean {
  if (toolCall.status === "error" || toolCall.status === "cancelled") return false
  if (toolCall.status === "awaiting_answer") return false
  if (toolCall.status === "pending") return false
  return toolCall.status === "done" || toolCall.result != null || toolCall.status == null
}

export function countSuccessfulToolCalls(toolCalls: ToolCallInfo[]): number {
  return toolCalls.filter(isSuccessfulToolCall).length
}

export function countPendingToolCalls(toolCalls: ToolCallInfo[]): number {
  return toolCalls.filter(
    (toolCall) => toolCall.status === "pending" || toolCall.status === "awaiting_answer",
  ).length
}

export function formatToolCallCount(count: number): string {
  return `已执行 ${count} 次工具调用`
}

export function summarizeToolCalls(toolCalls: ToolCallInfo[]): ToolSummaryTag[] {
  const outputTagMap = new Map<string, ToolSummaryTag>()
  const counts = new Map<string, number>()
  const individualTags: ToolSummaryTag[] = []

  for (const toolCall of toolCalls.filter(isSuccessfulToolCall)) {
    const normalized = formatToolName(toolCall.name)
    const args = safeParseJson(toolCall.arguments) as Record<string, unknown> | null

    if (normalized === "Agent" || normalized === "FinishTask") continue

    if (INDIVIDUAL_SUMMARY_TOOL_NAMES.has(normalized)) {
      if (normalized === "Bash") {
        individualTags.push({
          key: `${individualTags.length}-${toolCall.id}`,
          label: getCommandDescription(args) || "执行命令行操作",
          tone: "action",
        })
        continue
      }

      if (normalized === "BgBash") {
        individualTags.push({
          key: `${individualTags.length}-${toolCall.id}`,
          label: getCommandDescription(args) || "后台执行命令",
          tone: "action",
        })
        continue
      }
    }

    const outputTag = getToolOutputTag(toolCall)
    if (outputTag) {
      const fileLabel = outputTag.label.replace(/^[^\s]+\s+/, "")
      const existing = outputTagMap.get(fileLabel)
      if (existing?.label.startsWith("📄")) {
        continue
      }
      outputTagMap.set(fileLabel, {
        ...outputTag,
        key: fileLabel,
        label:
          normalized === "Write" ||
          existing?.label.startsWith("📝")
            ? `📄 ${fileLabel}`
            : outputTag.label,
      })
      continue
    }

    counts.set(normalized, (counts.get(normalized) ?? 0) + 1)
  }

  const aggregatedCountTags: ToolSummaryTag[] = []
  for (const [normalized, count] of counts.entries()) {
    const template = TOOL_SUMMARY_TEMPLATES[normalized]
    const label = template ? template(count) : `${TOOL_DISPLAY_LABELS[normalized] ?? normalized} ×${count}`
    aggregatedCountTags.push({
      key: `${normalized}-${count}`,
      label,
      tone: "action",
    })
  }

  const outputTags = [...outputTagMap.values()].sort((left, right) =>
    left.label.localeCompare(right.label),
  )
  const sortedCountTags = aggregatedCountTags.sort((left, right) =>
    left.label.localeCompare(right.label),
  )
  const merged = [...individualTags, ...outputTags, ...sortedCountTags]

  if (merged.length <= 5) return merged

  return [
    ...merged.slice(0, 5),
    {
      key: `overflow-${merged.length - 5}`,
      label: `+${merged.length - 5} 更多`,
      tone: "action",
    },
  ]
}

function getMessageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
}

export function hasNaturalLanguageText(message: ChatMessage): boolean {
  return getMessageText(message).trim().length > 0
}

export function findAnchorMessageIndex(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (hasNaturalLanguageText(messages[index])) {
      return index
    }
  }
  return Math.max(messages.length - 1, 0)
}

export function getCollapsedTurnSegments(messages: ChatMessage[]): {
  anchorIndex: number
  summaryMessages: ChatMessage[]
  visibleMessages: ChatMessage[]
} {
  if (messages.length === 0) {
    return { anchorIndex: 0, summaryMessages: [], visibleMessages: [] }
  }

  const anchorIndex = findAnchorMessageIndex(messages)
  return {
    anchorIndex,
    summaryMessages: messages.slice(0, anchorIndex),
    visibleMessages: messages.slice(anchorIndex),
  }
}

export function getLatestPendingToolName(toolCalls: ToolCallInfo[]): string | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    if (
      toolCalls[index].status === "pending" ||
      toolCalls[index].status === "awaiting_answer"
    ) {
      return formatToolName(toolCalls[index].name)
    }
  }
  return null
}

export function getFinishTaskTitle(toolCalls: ToolCallInfo[]): string | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    if (formatToolName(toolCalls[index].name) !== "FinishTask") continue
    const args = safeParseJson(toolCalls[index].arguments)
    if (!isPlainObject(args)) continue
    const title = typeof args.title === "string" ? args.title.trim() : ""
    if (title) return title
  }
  return null
}

export function getTextContentSegments(messages: ChatMessage[]): string[] {
  return messages
    .map((message) => {
      if (typeof message.content === "string") return message.content
      return message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
    })
    .map((text) => text.trim())
    .filter(Boolean)
}

export function getLastTextSegment(messages: ChatMessage[]): string {
  const texts = getTextContentSegments(messages)
  return texts[texts.length - 1] ?? ""
}

export function countMessageLines(message: ChatMessage): number {
  const text = typeof message.content === "string" ? message.content : ""
  const reasoningLines = message.reasoning ? message.reasoning.split("\n").length : 0
  const textLines = text.trim() ? text.trim().split("\n").length : 0
  const toolLines = message.tool_calls?.length ?? 0
  return reasoningLines + textLines + toolLines
}

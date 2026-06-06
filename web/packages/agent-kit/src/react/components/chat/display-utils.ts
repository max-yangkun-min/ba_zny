import type { ChatMessage, ToolCallInfo } from "../../schemas/message"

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
  get_skill_content: "GetSkillContent",
  glob: "Glob",
  grep: "Grep",
  list_skill_tools: "ListSkillTools",
  load_skill_tools: "LoadSkillTools",
  ls: "Ls",
  read: "Read",
  run_skill_tool: "RunSkillTool",
  search_skills: "SearchSkills",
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
  Ls: "列出目录",
  Glob: "匹配文件",
  Grep: "搜索文本",
  WebSearch: "搜索网页",
  WebFetch: "整理网页内容",
  Agent: "派生子智能体",
  AskUserQuestion: "向用户提问",
  SearchSkills: "搜索技能",
  GetSkillContent: "读取技能",
  ListSkillTools: "查看工具列表",
  LoadSkillTools: "加载技能",
  RunSkillTool: "执行技能工具",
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
  Ls: (n) => `查看 ${n} 个目录`,
  Glob: (n) => `匹配 ${n} 组文件`,
  Grep: (n) => `搜索 ${n} 次文本`,
  WebSearch: (n) => `搜索 ${n} 次网页`,
  WebFetch: (n) => `整理 ${n} 次网页`,
  SearchSkills: (n) => `搜索 ${n} 次技能`,
  GetSkillContent: (n) => `读取 ${n} 个技能`,
  ListSkillTools: (n) => `查看 ${n} 个工具列表`,
  RunSkillTool: (n) => `执行 ${n} 个技能工具`,
  Agent: (n) => `调用 ${n} 个子智能体`,
}

const OUTPUT_TOOL_ICONS: Record<string, string> = {
  Write: "📄",
  Edit: "📝",
}

const PRIORITY_FILE_KEYS = [
  "file_path",
  "output_file",
  "output_path",
  "path",
  "filepath",
  "target_file",
  "destination",
  "filename",
]

const FILE_PATH_PATTERN =
  /(?:^|[\s"'`：:])([^\s"'`,;:)\]}，。；、]+?\.[a-z0-9]{1,8})(?=$|[\s"'`,.;:)\]}，。；、])/i

export type ToolTone = "emerald" | "blue" | "amber" | "red"

export interface ToolSummaryTag {
  key: string
  label: string
  tone: "emerald" | "blue"
}

const INDIVIDUAL_SUMMARY_TOOL_NAMES = new Set(["RunSkillTool", "Bash", "BgBash"])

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

/** Generic spec labels that should NOT be treated as per-call display names. */
const GENERIC_DISPLAY_NAMES = new Set(Object.values(TOOL_DISPLAY_LABELS))

function getRunSkillDisplayName(
  toolCall: ToolCallInfo,
  args: Record<string, unknown> | null,
): string {
  // Prefer per-call display name from arguments over the spec-level generic label.
  const argDisplayName = getStringArgValue(args, "display_name")
  if (argDisplayName) return argDisplayName

  // Only use toolCall.display_name if it's not a generic spec label
  const displayName = toolCall.display_name?.trim() ?? ""
  if (displayName && (displayName === "写入文件" || !GENERIC_DISPLAY_NAMES.has(displayName))) {
    return displayName
  }

  const argToolName = getStringArgValue(args, "tool_name")
  if (argToolName) return argToolName

  return ""
}

function getCommandDescription(args: Record<string, unknown> | null): string {
  return getStringArgValue(args, "description")
}

function findFileLikeValue(value: unknown, depth = 0, allowPlainString = false): string | null {
  if (depth > 3) return null
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (allowPlainString || trimmed.includes("/") || /\.[a-z0-9]{1,8}$/i.test(trimmed)) {
      return trimmed
    }
    return null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFileLikeValue(item, depth + 1, allowPlainString)
      if (found) return found
    }
    return null
  }
  if (isPlainObject(value)) {
    for (const key of PRIORITY_FILE_KEYS) {
      const direct = findFileLikeValue(value[key], depth + 1, true)
      if (direct) return direct
    }
    for (const nested of Object.values(value)) {
      const found = findFileLikeValue(nested, depth + 1, allowPlainString)
      if (found) return found
    }
  }
  return null
}

function extractFilePathFromText(text: string): string | null {
  return text.match(FILE_PATH_PATTERN)?.[1] ?? null
}

function extractFilePathFromResult(result: unknown): string | null {
  if (typeof result === "string") {
    const parsed = safeParseJson(result)
    if (parsed != null && parsed !== result) {
      const found = extractFilePathFromResult(parsed)
      if (found) return found
    }
    return extractFilePathFromText(result)
  }
  if (Array.isArray(result)) {
    for (const item of result) {
      const found = extractFilePathFromResult(item)
      if (found) return found
    }
    return null
  }
  if (isPlainObject(result)) {
    for (const key of PRIORITY_FILE_KEYS) {
      const direct = findFileLikeValue(result[key], 0, true)
      if (direct) return direct
    }
    for (const nested of Object.values(result)) {
      const found = extractFilePathFromResult(nested)
      if (found) return found
    }
  }
  return null
}

function isWriteLikeRunSkillTool(label: string, args: Record<string, unknown> | null): boolean {
  const normalizedLabel = label.trim()
  if (normalizedLabel === "写入文件" || /write/i.test(normalizedLabel)) return true

  const toolName = getStringArgValue(args, "tool_name")
  if (/write/i.test(toolName)) return true

  return false
}

function formatFileName(filePath: string): string {
  return filePath.split("/").pop() ?? filePath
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
 * Uses tool arguments to provide specific context (e.g., skill name, file path).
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

  switch (normalized) {
    case "RunSkillTool": {
      const runSkillDisplayName = getRunSkillDisplayName(toolCall, args)
      if (runSkillDisplayName) {
        const filePath = extractToolFilePath(toolCall)
        if (filePath && isWriteLikeRunSkillTool(runSkillDisplayName, args)) {
          return `${runSkillDisplayName}「${formatFileName(filePath)}」`
        }
        return runSkillDisplayName
      }
      return "执行技能工具"
    }
    case "Bash": {
      const description = getCommandDescription(args)
      return description || "执行命令行操作"
    }
    case "BgBash": {
      const description = getCommandDescription(args)
      return description ? `后台执行：${description}` : "后台执行命令"
    }
    case "Read":
    case "Write":
    case "Edit": {
      const description = getCommandDescription(args)
      return description || baseLabel
    }
    case "Ls": {
      const path = args && typeof args.path === "string" ? args.path : ""
      return path ? `${baseLabel}「${path}」` : baseLabel
    }
    case "Glob": {
      const pattern = args && typeof args.pattern === "string" ? args.pattern : ""
      return pattern ? `${baseLabel}「${pattern}」` : baseLabel
    }
    case "Grep": {
      const pattern = args && typeof args.pattern === "string" ? args.pattern : ""
      return pattern ? `${baseLabel}「${pattern}」` : baseLabel
    }
    case "WebSearch":
    case "WebFetch": {
      const query = args && typeof args.query === "string" ? args.query : ""
      return query ? `${baseLabel}「${query}」` : baseLabel
    }
    case "GetSkillContent": {
      const skillName =
        args && typeof args.skill_id === "string"
          ? args.skill_id
          : args && typeof args.skill_name === "string"
            ? args.skill_name
            : ""
      return skillName ? `${baseLabel}「${skillName}」` : baseLabel
    }
    case "SearchSkills": {
      const query = args && typeof args.query === "string" ? args.query : ""
      return query ? `${baseLabel}「${query}」` : baseLabel
    }
    case "ListSkillTools": {
      const skillId = args && typeof args.skill_id === "string" ? args.skill_id : ""
      return skillId ? `${baseLabel}「${skillId}」` : baseLabel
    }
    case "LoadSkillTools":
      return "加载技能"
    case "FinishTask": {
      const title = args && typeof args.title === "string" ? args.title : ""
      return title ? `${baseLabel}：${title}` : baseLabel
    }
    default:
      return baseLabel
  }
}

export function getToolTone(status?: ToolCallInfo["status"]): ToolTone {
  if (status === "error" || status === "cancelled") return "red"
  if (status === "awaiting_answer") return "amber"
  if (status === "pending") return "blue"
  return "emerald"
}

export function getToolStatusLabel(status?: ToolCallInfo["status"]): string {
  if (status === "pending") return "运行中"
  if (status === "awaiting_answer") return "等待回答"
  if (status === "error") return "错误"
  if (status === "cancelled") return "已取消"
  return "完成"
}

export function getAggregateToolTone(toolCalls: ToolCallInfo[]): ToolTone {
  if (
    toolCalls.some((toolCall) => toolCall.status === "error" || toolCall.status === "cancelled")
  ) {
    return "red"
  }
  if (toolCalls.some((toolCall) => toolCall.status === "awaiting_answer")) {
    return "amber"
  }
  if (toolCalls.some((toolCall) => toolCall.status === "pending")) {
    return "blue"
  }
  return "emerald"
}

export function extractToolFilePath(toolCall: ToolCallInfo): string | null {
  const formattedName = formatToolName(toolCall.name)
  const argsValue = safeParseJson(toolCall.arguments)
  let filePath: string | null = null

  if (formattedName === "Read" || formattedName === "Write" || formattedName === "Edit") {
    filePath = findFileLikeValue(argsValue)
  } else if (formattedName === "RunSkillTool") {
    filePath = findFileLikeValue(argsValue) ?? extractFilePathFromResult(toolCall.result)
  }

  if (!filePath || isInternalStatusFile(filePath)) return null
  return filePath
}

export function getToolOutputTag(toolCall: ToolCallInfo): ToolSummaryTag | null {
  const toolName = formatToolName(toolCall.name)
  const filePath = extractToolFilePath(toolCall)
  const icon = OUTPUT_TOOL_ICONS[toolName]

  if (!icon || !filePath) return null

  return {
    key: `${toolCall.id}-${filePath}`,
    label: `${icon} ${filePath.split("/").pop() ?? filePath}`,
    tone: "blue",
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
      if (normalized === "RunSkillTool") {
        const runSkillDisplayName = getRunSkillDisplayName(toolCall, args)
        const filePath = extractToolFilePath(toolCall)
        if (filePath && isWriteLikeRunSkillTool(runSkillDisplayName, args)) {
          individualTags.push({
            key: `${individualTags.length}-${toolCall.id}`,
            label: `📄 ${formatFileName(filePath)}`,
            tone: "blue",
          })
          continue
        }
        individualTags.push({
          key: `${individualTags.length}-${toolCall.id}`,
          label: runSkillDisplayName || "执行技能工具",
          tone: "emerald",
        })
        continue
      }

      if (normalized === "Bash") {
        individualTags.push({
          key: `${individualTags.length}-${toolCall.id}`,
          label: getCommandDescription(args) || "执行命令行操作",
          tone: "emerald",
        })
        continue
      }

      if (normalized === "BgBash") {
        individualTags.push({
          key: `${individualTags.length}-${toolCall.id}`,
          label: getCommandDescription(args) || "后台执行命令",
          tone: "emerald",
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
      tone: "emerald",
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
      tone: "emerald",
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

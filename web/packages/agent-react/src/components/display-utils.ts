import type { ToolCallInfo } from "@blade-hq/agent-client"

/** 工具名归一化别名表：把后端各种命名风格统一为展示用的驼峰名。 */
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

/** 系统工具的中文展示名。 */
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
  FinishTask: "任务完成",
  ExitPlanMode: "提交计划",
  ListSessions: "列出历史会话",
  GetSessionHistory: "读取会话历史",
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

export type ToolTone = "emerald" | "blue" | "amber" | "red"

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

/** 技能的入口文件名（registry 认这两个）。 */
const SKILL_ENTRY_FILE_NAMES = new Set(["skill.md", "command.md"])

/** 这些目录名只是容器，不是技能名。 */
const NON_SKILL_DIR_NAMES = new Set([".", "..", ".agent", ".agents", ".claude", "skill_data", "skills"])

/**
 * 技能入口文件的所在目录就是技能名（`.agent/skills/<技能名>/SKILL.md`）。
 * 只显示 "SKILL.md" 用户看不出读的是哪个技能。
 *
 * 改这里必须同步 apps/web/src/agent/components/chat/display-utils.ts 的同名函数。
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

/** 归一化工具名：去掉命名空间前缀并映射到别名表（如 "fork:Agent" → "Agent"）。 */
export function formatToolName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return name

  const stripped = trimmed.split(":").pop()?.split("/").pop()?.split(".").pop()?.trim() || trimmed
  const normalized = stripped
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()

  return TOOL_NAME_ALIASES[normalized] ?? stripped
}

// 与 apps/web 的同名函数保持一致：只从文件读写工具提取用户可定位的路径。
export function extractToolFilePath(toolCall: ToolCallInfo): string | null {
  return extractToolFilePaths(toolCall)[0] ?? null
}

/** 从文件类工具参数中提取全部可定位的文件路径（按出现顺序去重）。 */
export function extractToolFilePaths(toolCall: ToolCallInfo): string[] {
  const formattedName = formatToolName(toolCall.name)
  if (!["Read", "Write", "Edit", "MultiEdit"].includes(formattedName)) return []
  const paths: string[] = []
  const collect = (value: unknown, depth = 0, allowPlainString = false) => {
    if (depth > 4) return
    if (typeof value === "string") {
      const path = value.trim()
      if (path && (allowPlainString || path.includes("/") || path.includes("\\") || /\.[a-z0-9]{1,8}$/i.test(path)) && !path.split(/[\\/]/).pop()?.toLowerCase().includes("phase.json") && !paths.includes(path)) paths.push(path)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1, allowPlainString)
      return
    }
    if (!isPlainObject(value)) return
    for (const key of PRIORITY_FILE_KEYS) collect(value[key], depth + 1, true)
    // Only explicit path-bearing keys are traversed; arbitrary content may
    // contain slashes and must not become a misleading file path.
    for (const nested of Object.values(value)) if (nested && typeof nested === "object") collect(nested, depth + 1, false)
  }
  collect(safeParseJson(toolCall.arguments))
  return paths
}

/**
 * 返回工具调用的中文展示标签：优先取参数里的 description，
 * 其次取后端下发的 display_name / 系统工具中文名。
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

  const description = getStringArgValue(args, "description")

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
    const title = getStringArgValue(args, "title")
    return title ? `${baseLabel}：${title}` : baseLabel
  }

  return description || baseLabel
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

export function formatToolDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = Math.round(seconds % 60)
  return remainingSeconds > 0 ? `${minutes}m${remainingSeconds}s` : `${minutes}m`
}

/** 参数 JSON 美化：无法解析时按原文展示。 */
export function formatToolArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

const RESULT_PREVIEW_LIMIT = 4000

/** 工具结果的文本化 + 截断：长结果只在折叠面板里展示前若干字符。 */
export function formatToolResult(result: unknown): string {
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2)
  if (text == null) return ""
  if (text.length <= RESULT_PREVIEW_LIMIT) return text
  return `${text.slice(0, RESULT_PREVIEW_LIMIT)}\n…（结果过长，已截断）`
}

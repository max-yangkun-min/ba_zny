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

const RESULT_PREVIEW_LIMIT = 4000

/** 工具结果的文本化 + 截断：长结果只在折叠面板里展示前若干字符。 */
export function formatToolResult(result: unknown): string {
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2)
  if (text == null) return ""
  if (text.length <= RESULT_PREVIEW_LIMIT) return text
  return `${text.slice(0, RESULT_PREVIEW_LIMIT)}\n…（结果过长，已截断）`
}

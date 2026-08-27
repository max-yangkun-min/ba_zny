export type ContextAction = "published" | "retained" | "removed"

/** Safe display-source metadata retained for headless consumers. */
export type ContextSourceInfo = Record<string, unknown>

export interface ContextProjectionData {
  context_kind: string
  context_key: string
  context_name: string
  context_order: number
  context_action: ContextAction
  context_revision: string
  display_title?: string | null
  display_summary?: string | null
  sources: ContextSourceInfo[]
}

export interface ContextProjectionFields {
  context_kind?: string | null
  context_key?: string | null
  context_name?: string | null
  context_order?: number | null
  context_action?: ContextAction | null
  context_revision?: string | null
  display_title?: string | null
  display_summary?: string | null
  sources?: ContextSourceInfo[] | null
}

export interface ContextDisplayState {
  title: string
  summary: string
  detail: string
  isRemoved: boolean
}

const BUILTIN_CONTEXT_TITLES: Record<string, string> = {
  "agent-instructions": "项目说明",
  "skill-catalog": "可用能力",
  "runtime-context": "当前工作环境",
  "workspace-context": "当前工作区环境",
}

const BUILTIN_CONTEXT_DETAILS: Record<string, string> = {
  "agent-instructions": "这些说明会帮助智能体理解当前项目和工作要求。",
  "skill-catalog": "这些能力会帮助智能体选择合适的方式完成任务。",
  "runtime-context": "这些信息会帮助智能体了解当前文件夹和运行条件。",
  "workspace-context": "这些信息会帮助智能体了解当前工作目录、文件和运行环境。",
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

export function contextProjectionData(
  fields: ContextProjectionFields,
): ContextProjectionData | null {
  const contextKind = nonEmptyString(fields.context_kind)
  const contextKey = nonEmptyString(fields.context_key)
  const contextName = nonEmptyString(fields.context_name)
  const contextRevision = nonEmptyString(fields.context_revision)
  if (
    !contextKind ||
    !contextKey ||
    !contextName ||
    !contextRevision ||
    typeof fields.context_order !== "number" ||
    !Number.isFinite(fields.context_order) ||
    !fields.context_action
  ) {
    return null
  }
  return {
    context_kind: contextKind,
    context_key: contextKey,
    context_name: contextName,
    context_order: fields.context_order,
    context_action: fields.context_action,
    context_revision: contextRevision,
    display_title: nonEmptyString(fields.display_title),
    display_summary: nonEmptyString(fields.display_summary),
    sources: Array.isArray(fields.sources) ? fields.sources : [],
  }
}

/** The single status-to-display mapping used by both React chat surfaces. */
export function getContextDisplayState(
  context: ContextProjectionData,
): ContextDisplayState {
  const title =
    BUILTIN_CONTEXT_TITLES[context.context_kind] ??
    nonEmptyString(context.display_title) ??
    "对话背景"
  const isRemoved = context.context_action === "removed"
  const summary =
    nonEmptyString(context.display_summary) ??
    (isRemoved
      ? "已停止用于后续对话"
      : context.context_action === "retained"
        ? "继续用于后续对话"
        : context.context_kind === "agent-instructions"
          ? "已更新本次对话使用的项目说明"
          : context.context_kind === "skill-catalog"
            ? "已更新本次可用能力"
            : context.context_kind === "runtime-context"
              ? "已更新本次工作环境"
              : context.context_kind === "workspace-context"
                ? "已更新本次工作区环境"
              : "已更新本次对话背景")
  const detail = isRemoved
    ? `${title}已不再用于后续对话。`
    : (BUILTIN_CONTEXT_DETAILS[context.context_kind] ??
      "这些信息会帮助智能体理解当前任务。")
  return { title, summary, detail, isRemoved }
}

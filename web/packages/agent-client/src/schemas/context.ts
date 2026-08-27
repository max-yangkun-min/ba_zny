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

export interface ContextGroupDisplayState {
  title: string
  summary: string
  count: number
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
  // 后端为每个原子给了具体标题，优先用它。按 kind 查的表只是老历史条目的兜底：
  // 同一个 kind 下现在有多个原子（三份说明、两块运行环境），标题不能再按 kind 定。
  const title =
    nonEmptyString(context.display_title) ??
    BUILTIN_CONTEXT_TITLES[context.context_kind] ??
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

/**
 * 把一段渲染序列里连续的 Context 归成组。
 *
 * 入参是序列里每一项的 context kind，非 Context 项传 null；返回每一段连续
 * Context 的下标数组。纯下标运算，不认识任何 UI 类型，所以调试日志、Lite 视图
 * 和 SDK 卡片可以共用同一份分组判定，各自只管排版。
 */
export function groupAdjacentContextRuns(
  kinds: readonly (string | null)[],
): readonly (readonly number[])[] {
  const runs: number[][] = []
  let current: number[] | null = null
  kinds.forEach((kind, index) => {
    if (kind === null) {
      current = null
      return
    }
    if (current === null) {
      current = []
      runs.push(current)
    }
    current.push(index)
  })
  return runs
}

/** 折叠行的文案。展开后才逐条显示各自的标题与状态。 */
export function getContextGroupDisplayState(
  contexts: readonly ContextProjectionData[],
): ContextGroupDisplayState {
  const count = contexts.length
  if (count === 1) {
    const single = getContextDisplayState(contexts[0])
    return { title: single.title, summary: single.summary, count }
  }
  const removed = contexts.filter(
    (context) => context.context_action === "removed",
  ).length
  const updated = count - removed
  const parts: string[] = []
  if (updated > 0) parts.push(`${updated} 项已更新`)
  if (removed > 0) parts.push(`${removed} 项已停用`)
  return {
    title: "对话背景",
    summary: parts.join(" · ") || `${count} 项`,
    count,
  }
}

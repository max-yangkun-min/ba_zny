export type ModuleStatus =
  | "unassigned"
  | "not_started"
  | "in_progress"
  | "first_output"
  | "artifact_submitted"
  | "in_review"
  | "completed"

/** 从 timeline_json 和 session_id 得出当前状态（单一数据源） */
export function getModuleStatus(
  timelineJson: string | undefined | null,
  sessionId: string | null | undefined,
): ModuleStatus {
  if (!sessionId) return "unassigned"
  if (!timelineJson) return "not_started"
  try {
    const events = JSON.parse(timelineJson)
    if (!Array.isArray(events) || events.length === 0) return "not_started"
    const last = events[events.length - 1]
    const status = String(last?.status ?? "not_started")
    // 兼容旧值
    if (status === "has_output") return "first_output"
    return status as ModuleStatus
  } catch {
    return "not_started"
  }
}

/** 从 timeline 提取时间点（仅供甘特图使用） */
export function parseModuleTimeline(
  timelineJson: string | undefined | null,
): { startedAt: string | null; firstOutputAt: string | null } {
  if (!timelineJson) return { startedAt: null, firstOutputAt: null }
  try {
    const events = JSON.parse(timelineJson)
    if (!Array.isArray(events)) return { startedAt: null, firstOutputAt: null }
    let startedAt: string | null = null
    let firstOutputAt: string | null = null
    for (const item of events) {
      if (!item || typeof item !== "object") continue
      const status = String((item as { status?: unknown }).status ?? "")
      const at = String((item as { at?: unknown }).at ?? "")
      if (!at) continue
      if (!startedAt && (status === "in_progress" || status === "started")) startedAt = at
      if (!firstOutputAt && (status === "first_output" || status === "artifact_submitted" || status === "has_output"))
        firstOutputAt = at
    }
    return { startedAt, firstOutputAt }
  } catch {
    return { startedAt: null, firstOutputAt: null }
  }
}

export function getStatusLabel(status: ModuleStatus): string {
  switch (status) {
    case "unassigned":
      return "待分配"
    case "not_started":
      return "未开始"
    case "in_progress":
      return "进行中"
    case "first_output":
      return "初步成果"
    case "artifact_submitted":
      return "持续产出"
    case "in_review":
      return "审核中"
    case "completed":
      return "已完成"
    default:
      return "未知"
  }
}

export function getStatusClassName(status: ModuleStatus): string {
  switch (status) {
    case "unassigned":
    case "not_started":
      return "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
    case "in_progress":
      return "bg-sky-100 text-sky-700"
    case "first_output":
    case "artifact_submitted":
      return "bg-amber-100 text-amber-700"
    case "in_review":
      return "bg-purple-100 text-purple-700"
    case "completed":
      return "bg-emerald-100 text-emerald-700"
    default:
      return "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
  }
}

export function getStatusBarClassName(status: ModuleStatus): string {
  switch (status) {
    case "unassigned":
    case "not_started":
      return "bg-slate-200"
    case "in_progress":
      return "bg-sky-500"
    case "first_output":
      return "bg-yellow-500"
    case "artifact_submitted":
      return "bg-orange-500"
    case "in_review":
      return "bg-purple-500"
    case "completed":
      return "bg-emerald-500"
    default:
      return "bg-slate-200"
  }
}

export const MODULE_SOLUTION_MAP: Record<string, string> = {
  requirements_discussion: "sf_prd",
  ui_design: "sf_ui_design",
  technical_design: "sf_tech_design",
  work_split: "sf_task_assign",
}

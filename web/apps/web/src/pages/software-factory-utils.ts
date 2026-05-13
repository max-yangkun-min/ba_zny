export type ModuleProgress = "not_started" | "in_progress" | "has_output"

export type ModuleProgressData = Record<
  string,
  { hasShared: boolean; hasMessages: boolean; files: { name: string; path: string }[] }
>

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
      if (!firstOutputAt && (status === "artifact_submitted" || status === "has_output")) firstOutputAt = at
    }
    return { startedAt, firstOutputAt }
  } catch {
    return { startedAt: null, firstOutputAt: null }
  }
}

export function getModuleProgress(
  module: { session_id: string | null; first_output_at: string | null; module_key: string },
  progressData: ModuleProgressData | undefined,
): ModuleProgress {
  if (!module.session_id) return "not_started"
  if (module.first_output_at) return "has_output"
  if (progressData?.[module.module_key]?.hasShared) return "has_output"
  if (progressData?.[module.module_key]?.hasMessages) return "in_progress"
  return "not_started"
}

export function getProgressLabel(progress: ModuleProgress): string {
  if (progress === "not_started") return "未开始"
  if (progress === "has_output") return "有初步成果"
  return "进行中"
}

export function getProgressClassName(progress: ModuleProgress): string {
  if (progress === "not_started") {
    return "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
  }
  if (progress === "has_output") {
    return "bg-emerald-100 text-emerald-700"
  }
  return "bg-sky-100 text-sky-700"
}

export function getProgressBarClassName(progress: ModuleProgress): string {
  if (progress === "not_started") return "bg-slate-200"
  if (progress === "has_output") return "bg-emerald-500"
  return "bg-sky-500"
}

export const MODULE_SOLUTION_MAP: Record<string, string> = {
  requirements_discussion: "sf_prd",
  ui_design: "sf_ui_design",
  technical_design: "sf_tech_design",
  work_split: "sf_task_assign",
}

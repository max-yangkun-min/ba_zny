import type { ProjectTaskSummary } from "@/components/agent-board/api/types"
import type { FactoryProject } from "@/lib/factory-projects"

/** 项目的任务总数。 */
export function countTasks(counts: ProjectTaskSummary | undefined): number {
  if (!counts) return 0
  return counts.todo + counts.running + counts.review + counts.done + counts.archive
}

/** 还没做完（不在已完成、已归档列）的任务数。 */
export function countOpenTasks(counts: ProjectTaskSummary | undefined): number {
  if (!counts) return 0
  return counts.todo + counts.running + counts.review
}

export function summarizeTasks(counts: ProjectTaskSummary | undefined, project: FactoryProject) {
  const total = countTasks(counts)
  const inProgress = counts?.running ?? 0
  const inReview = counts?.review ?? 0
  const done = counts?.done ?? 0
  const archived = counts?.archive ?? 0

  if (inReview > 0) {
    return {
      label: `${inReview} 个待评审`,
      className: "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    }
  }
  if (inProgress > 0 || project.status === "running") {
    return {
      label: "开发中",
      className: "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    }
  }
  if (done > 0 && done + archived >= total && total > 0) {
    return {
      label: "已完成",
      className: "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    }
  }
  if (archived > 0 && archived >= total && total > 0) {
    return {
      label: "已归档",
      className: "border-border bg-muted text-muted-foreground",
    }
  }
  return {
    label: project.status === "pending" ? "待启动" : "已归档",
    className:
      project.status === "pending"
        ? "border-border bg-muted text-foreground"
        : "border-border bg-muted text-muted-foreground",
  }
}

export function formatRelativeTime(value: string | null | undefined) {
  if (!value) return ""
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return ""
  const diff = Date.now() - timestamp
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return "刚刚"
  if (diff < hour) return `${Math.max(1, Math.round(diff / minute))} 分钟前`
  if (diff < day) return `${Math.round(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.round(diff / day)} 天前`
  return `${Math.round(diff / (30 * day))} 个月前`
}

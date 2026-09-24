import type { BoardTask } from "@/components/agent-board/api/types"
import type { FactoryProject } from "@/lib/factory-projects"

/** 项目卡片摘要用到的任务精简形状，由共享的 board-tasks 缓存经 select 派生。 */
export interface AppDevTask {
  id: number
  status: "todo" | "running" | "review" | "done" | "archive"
  assignee_user_id: string | null
  origin_owner_user_id: string | null
  session_id: string | null
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value)
}

function toTask(raw: unknown): AppDevTask | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Record<string, unknown>
  const id = Number(item.id)
  if (!Number.isFinite(id)) return null
  const status = toText(item.status)
  return {
    id,
    status:
      status === "running" ||
      status === "review" ||
      status === "done" ||
      status === "archive"
        ? status
        : "todo",
    assignee_user_id: typeof item.assignee_user_id === "string" ? item.assignee_user_id : null,
    origin_owner_user_id:
      typeof item.origin_owner_user_id === "string" ? item.origin_owner_user_id : null,
    session_id: typeof item.session_id === "string" && item.session_id ? item.session_id : null,
  }
}


/** 与看板页共用 board-tasks 缓存：缓存里存接口原样返回的数组，这里的精简形状由 select 派生。 */
export function selectProjectTasks(data: BoardTask[]): AppDevTask[] {
  return data.map(toTask).filter((item): item is AppDevTask => Boolean(item))
}

export function summarizeTasks(tasks: AppDevTask[] | undefined, project: FactoryProject) {
  const total = tasks?.length ?? 0
  const inProgress = tasks?.filter((task) => task.status === "running").length ?? 0
  const inReview = tasks?.filter((task) => task.status === "review").length ?? 0
  const done = tasks?.filter((task) => task.status === "done").length ?? 0
  const archived = tasks?.filter((task) => task.status === "archive").length ?? 0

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

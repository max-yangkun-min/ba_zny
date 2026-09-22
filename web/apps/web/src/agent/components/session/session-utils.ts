import type { SessionInfo } from "../../schemas/session"

export type SessionGroupKey = "today" | "yesterday" | "week" | "older"

export const SESSION_GROUPS: SessionGroupKey[] = ["today", "yesterday", "week", "older"]

export const SESSION_GROUP_LABELS: Record<SessionGroupKey, string> = {
  today: "今天",
  yesterday: "昨天",
  week: "本周",
  older: "更早",
}

export const RELATIVE_TIME_FORMATTER = new Intl.RelativeTimeFormat("zh-CN", {
  numeric: "auto",
})

export function getSessionTimestamp(session: SessionInfo) {
  const value = Date.parse(session.updated_at || session.created_at)
  return Number.isNaN(value) ? 0 : value
}

export function getSessionLabel(session: SessionInfo, fallback = "未命名对话") {
  const normalized = session.intent?.trim()
  return normalized ? normalized : fallback
}

export function isDefaultSessionWorkspace(session: SessionInfo) {
  const workspacePath = session.workspace_path?.replaceAll("\\", "/")
  return (workspacePath?.endsWith(`/智能助手工作空间/${session.id}`) ?? false)
    || Boolean(session.chat_group_id && workspacePath === `/root/Groups/${session.chat_group_id}`)
}

export function shouldShowSessionInHistory(session: SessionInfo) {
  return !(session.status === "created" && !session.intent.trim())
}

export function isReplaySession(session: SessionInfo) {
  return session.replay_state?.status === "replay"
}

export function getDisplaySessionStatus(session: SessionInfo): SessionInfo["status"] {
  if (
    session.replay_state?.status === "autonomous" &&
    session.replay_state.autonomous_reason === "completed"
  ) {
    return "completed"
  }
  return session.status
}

export function startOfDay(date: Date) {
  const copy = new Date(date)
  copy.setHours(0, 0, 0, 0)
  return copy
}

export function startOfWeek(date: Date) {
  const copy = startOfDay(date)
  const day = copy.getDay()
  const diff = day === 0 ? 6 : day - 1
  copy.setDate(copy.getDate() - diff)
  return copy
}

export function getSessionGroup(timestamp: number, now = new Date()): SessionGroupKey {
  if (!timestamp) {
    return "older"
  }

  const sessionDate = new Date(timestamp)
  const today = startOfDay(now)
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  const thisWeek = startOfWeek(now)

  if (sessionDate >= today) {
    return "today"
  }

  if (sessionDate >= yesterday) {
    return "yesterday"
  }

  if (sessionDate >= thisWeek) {
    return "week"
  }

  return "older"
}

export function formatRelativeTime(timestamp: number, now = Date.now()) {
  if (!timestamp) {
    return "时间未知"
  }

  const diffSeconds = Math.round((timestamp - now) / 1000)
  const absSeconds = Math.abs(diffSeconds)

  if (absSeconds < 60) {
    return "刚刚"
  }

  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["minute", 60],
    ["hour", 60 * 60],
    ["day", 60 * 60 * 24],
    ["week", 60 * 60 * 24 * 7],
    ["month", 60 * 60 * 24 * 30],
    ["year", 60 * 60 * 24 * 365],
  ]

  for (let index = 0; index < units.length; index += 1) {
    const [unit, threshold] = units[index]
    const nextThreshold = units[index + 1]?.[1]

    if (!nextThreshold || absSeconds < nextThreshold) {
      return RELATIVE_TIME_FORMATTER.format(Math.round(diffSeconds / threshold), unit)
    }
  }

  return RELATIVE_TIME_FORMATTER.format(Math.round(diffSeconds / (60 * 60 * 24 * 365)), "year")
}

export function getStatusMeta(status: SessionInfo["status"]) {
  switch (status) {
    case "running":
      return {
        dotClass: "bg-[hsl(var(--secondary-foreground))]",
        toneClass:
          "border-[hsl(var(--border))] bg-[hsl(var(--muted))] text-[hsl(var(--secondary-foreground))]",
        label: "运行中",
      }
    case "failed":
      return {
        dotClass: "bg-[hsl(var(--swf-danger))]",
        toneClass:
          "border-[hsl(var(--swf-danger)/0.2)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
        label: "异常",
      }
    case "waiting_for_input":
      return {
        dotClass: "bg-[hsl(var(--swf-warning))]",
        toneClass:
          "border-[hsl(var(--swf-warning)/0.2)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
        label: "待补充",
      }
    case "completed":
      return {
        dotClass: "bg-[hsl(var(--swf-success))]",
        toneClass:
          "border-[hsl(var(--swf-success)/0.2)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
        label: "已完成",
      }
    case "interrupted":
      return {
        dotClass: "bg-[hsl(var(--swf-warning))]",
        toneClass:
          "border-[hsl(var(--swf-warning)/0.2)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
        label: "已中断",
      }
    default:
      return {
        dotClass: "bg-[hsl(var(--muted-foreground))]",
        toneClass:
          "border-[hsl(var(--border))] bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]",
        label: "准备中",
      }
  }
}

export function isSkillEditorSession(session?: Pick<SessionInfo, "solution_id" | "template_id">) {
  return session?.solution_id === "skill_editor" || session?.template_id === "skill_editor"
}

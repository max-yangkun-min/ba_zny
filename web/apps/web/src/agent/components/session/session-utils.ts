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
  return workspacePath?.endsWith(`/智能助手工作空间/${session.id}`) ?? false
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
        dotClass: "bg-emerald-400",
        toneClass: "border-emerald-500/20 bg-emerald-500/8 text-emerald-300",
        label: "运行中",
      }
    case "failed":
      return {
        dotClass: "bg-rose-400",
        toneClass: "border-rose-500/20 bg-rose-500/8 text-rose-300",
        label: "异常",
      }
    case "waiting_for_input":
      return {
        dotClass: "bg-violet-400",
        toneClass: "border-violet-500/20 bg-violet-500/8 text-violet-300",
        label: "待补充",
      }
    case "completed":
      return {
        dotClass: "bg-sky-400",
        toneClass: "border-sky-500/20 bg-sky-500/8 text-sky-300",
        label: "已完成",
      }
    case "interrupted":
      return {
        dotClass: "bg-amber-400",
        toneClass: "border-amber-500/20 bg-amber-500/8 text-amber-300",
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

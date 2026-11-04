import type { ScheduledTaskCalendarItemData } from "@/agent"

export type ScheduleKind = "daily" | "weekly" | "monthly"
export type ScheduleDraft =
  | { kind: ScheduleKind; day: string; time: string; rawCron?: undefined }
  | { kind: "custom"; day: string; time: string; rawCron: string }

export const WEEK_DAYS = ["日", "一", "二", "三", "四", "五", "六"]
export const MONTH_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "long",
})
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
})

function dateKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function monthStart(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

export function monthEnd(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999)
}

export function addMonths(date: Date, count: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + count, 1)
}

export function buildCalendarCells(month: Date) {
  const first = monthStart(month)
  const start = new Date(first)
  start.setDate(first.getDate() - first.getDay())
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start)
    date.setDate(start.getDate() + index)
    return {
      date,
      key: dateKey(date),
      inMonth: date.getMonth() === month.getMonth(),
      isToday: dateKey(date) === dateKey(new Date()),
    }
  })
}

export function formatDateTime(value: string | null, timezone?: string): string {
  if (!value) return "未安排"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "—"
  return timezone
    ? new Intl.DateTimeFormat("zh-CN", {
        timeZone: timezone,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(date)
    : DATE_TIME_FORMATTER.format(date)
}

export function describeCron(cron: string): string {
  const parsed = parseCron(cron)
  if (cron === "*/30 * * * *" || cron === "0,30 * * * *") return "每半小时"
  if (cron === "0 * * * *") return "每小时"
  if (parsed.kind === "custom") {
    const [minute, hour, day, month, weekday] = cron.split(/\s+/)
    if ([minute, hour, day, month].every((part) => /^\d+$/.test(part)) && weekday === "*") {
      return `${month}月${day}日 ${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`
    }
    return "按约定时间执行"
  }
  if (parsed.kind === "daily") {
    return `每天 ${parsed.time}`
  }
  if (parsed.kind === "weekly") {
    const weekNames = ["日", "一", "二", "三", "四", "五", "六"]
    return `每周${weekNames[Number(parsed.day)]} ${parsed.time}`
  }
  if (parsed.kind === "monthly") {
    return `每月 ${parsed.day} 号 ${parsed.time}`
  }
  return cron
}

function isNumberPart(value: string): boolean {
  return /^\d+$/.test(value)
}

function parseCron(cron: string): ScheduleDraft {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return { kind: "custom", day: "1", time: "08:00", rawCron: cron }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts
  if (!isNumberPart(minute) || !isNumberPart(hour) || month !== "*") {
    return { kind: "custom", day: "1", time: "08:00", rawCron: cron }
  }
  const minuteNumber = Number(minute)
  const hourNumber = Number(hour)
  if (minuteNumber < 0 || minuteNumber > 59 || hourNumber < 0 || hourNumber > 23) {
    return { kind: "custom", day: "1", time: "08:00", rawCron: cron }
  }
  const time = `${String(hourNumber).padStart(2, "0")}:${String(minuteNumber).padStart(2, "0")}`
  if (dayOfMonth === "*" && dayOfWeek === "*") {
    return { kind: "daily", day: "1", time }
  }
  if (dayOfMonth === "*" && isNumberPart(dayOfWeek)) {
    const day = Number(dayOfWeek)
    if (day >= 0 && day <= 6) return { kind: "weekly", day: String(day), time }
  }
  if (isNumberPart(dayOfMonth) && dayOfWeek === "*") {
    const day = Number(dayOfMonth)
    if (day >= 1 && day <= 31) return { kind: "monthly", day: String(day), time }
  }
  return { kind: "custom", day: "1", time: "08:00", rawCron: cron }
}

export function groupOccurrences(items: ScheduledTaskCalendarItemData[]) {
  const result = new Map<string, { taskId: string; title: string; time: string }[]>()
  for (const item of items) {
    for (const occurrence of item.occurrences) {
      const date = new Date(occurrence)
      if (Number.isNaN(date.getTime())) continue
      const key = dateKey(date)
      const entries = result.get(key) ?? []
      entries.push({
        taskId: item.task_id,
        title: item.title,
        time: date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
      })
      result.set(key, entries)
    }
  }
  for (const entries of result.values()) {
    entries.sort((a, b) => a.time.localeCompare(b.time))
  }
  return result
}

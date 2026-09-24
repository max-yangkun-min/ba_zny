import type {
  ScheduledTaskCalendarItemData,
  ScheduledTaskCreatePayload,
  ScheduledTaskData,
  ScheduledTaskUpdatePayload,
} from "@/agent"

export interface ScheduledTaskFormState {
  title: string
  schedule: ScheduleDraft
  hasExpiration: boolean
  expiresDate: string
  prompt: string
  skipConfirmations: boolean
  model: string
}

export type ScheduleKind = "daily" | "weekly" | "monthly"
export type ScheduleDraft =
  | { kind: ScheduleKind; day: string; time: string; rawCron?: undefined }
  | { kind: "custom"; day: string; time: string; rawCron: string }

export const WEEK_DAYS = ["日", "一", "二", "三", "四", "五", "六"]
export const WEEK_OPTIONS = [
  { label: "周日", value: "0" },
  { label: "周一", value: "1" },
  { label: "周二", value: "2" },
  { label: "周三", value: "3" },
  { label: "周四", value: "4" },
  { label: "周五", value: "5" },
  { label: "周六", value: "6" },
]
export const TIME_OPTIONS = Array.from({ length: 48 }, (_, index) => {
  const hour = Math.floor(index / 2)
  const minute = index % 2 === 0 ? "00" : "30"
  return `${String(hour).padStart(2, "0")}:${minute}`
})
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

function dateKeyInTimeZone(value: string, timezone: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date)
  const getPart = (type: string) => parts.find((part) => part.type === type)?.value ?? ""
  const year = getPart("year")
  const month = getPart("month")
  const day = getPart("day")
  return year && month && day ? `${year}-${month}-${day}` : ""
}

function endOfDayInTimeZone(dateValue: string, timezone: string): string {
  const [year, month, day] = dateValue.split("-").map(Number)
  if (!year || !month || !day) return `${dateValue}T23:59:59.999Z`

  const target = Date.UTC(year, month - 1, day, 23, 59, 59, 999)
  const guess = new Date(target)
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(guess)
  const getPart = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  const rendered = Date.UTC(
    getPart("year"),
    getPart("month") - 1,
    getPart("day"),
    getPart("hour"),
    getPart("minute"),
    getPart("second"),
    999,
  )
  return new Date(guess.getTime() + target - rendered).toISOString()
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

export function formatDateTime(value: string | null): string {
  if (!value) return "未安排"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "—"
  return DATE_TIME_FORMATTER.format(date)
}

export function describeCron(cron: string): string {
  const parsed = parseCron(cron)
  if (parsed.kind === "custom") return cron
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

function compileCron(schedule: ScheduleDraft): string {
  if (schedule.kind === "custom") return schedule.rawCron
  const [hour, minute] = schedule.time.split(":")
  if (schedule.kind === "daily") return `${Number(minute)} ${Number(hour)} * * *`
  if (schedule.kind === "weekly") return `${Number(minute)} ${Number(hour)} * * ${schedule.day}`
  return `${Number(minute)} ${Number(hour)} ${schedule.day} * *`
}

export function initialForm(task: ScheduledTaskData | null): ScheduledTaskFormState {
  const schedule = task ? parseCron(task.cron) : ({ kind: "daily", day: "1", time: "08:00" } as const)
  return {
    title: task?.title ?? "",
    schedule,
    hasExpiration: Boolean(task?.expires_at),
    expiresDate: task?.expires_at ? dateKeyInTimeZone(task.expires_at, task.timezone) : "",
    prompt: task?.prompt ?? "",
    skipConfirmations: task?.skip_confirmations ?? false,
    model: task?.model ?? "",
  }
}

export function toPayload(
  form: ScheduledTaskFormState,
  isEditing: false,
  timezone: string,
): ScheduledTaskCreatePayload
export function toPayload(
  form: ScheduledTaskFormState,
  isEditing: true,
  timezone: string,
  expirationTouched: boolean,
): ScheduledTaskUpdatePayload
export function toPayload(
  form: ScheduledTaskFormState,
  isEditing: boolean,
  timezone: string,
  expirationTouched = true,
): ScheduledTaskCreatePayload | ScheduledTaskUpdatePayload {
  const payload: ScheduledTaskCreatePayload | ScheduledTaskUpdatePayload = {
    title: form.title.trim(),
    prompt: form.prompt.trim(),
    cron: compileCron(form.schedule),
    skip_confirmations: form.skipConfirmations,
    model: form.model.trim() ? form.model.trim() : null,
  }
  if (!isEditing || expirationTouched) {
    payload.expires_at =
      form.hasExpiration && form.expiresDate ? endOfDayInTimeZone(form.expiresDate, timezone) : null
  }
  if (!isEditing) {
    payload.timezone = timezone
    payload.enabled = true
  }
  return payload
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

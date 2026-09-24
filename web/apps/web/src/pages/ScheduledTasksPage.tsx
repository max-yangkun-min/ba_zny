import {
  scheduledTasksApi,
  type ScheduledTaskCalendarItemData,
  type ScheduledTaskCreatePayload,
  type ScheduledTaskData,
  type ScheduledTaskRunData,
  type ScheduledTaskUpdatePayload,
} from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ListTodo,
  Loader2,
  Pencil,
  PlayCircle,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react"
import { Fragment, useMemo, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

type ScheduledTab = "calendar" | "tasks"
type ScheduleKind = "daily" | "weekly" | "monthly"
type ScheduleDraft =
  | { kind: ScheduleKind; day: string; time: string; rawCron?: undefined }
  | { kind: "custom"; day: string; time: string; rawCron: string }

const WEEK_DAYS = ["日", "一", "二", "三", "四", "五", "六"]
const WEEK_OPTIONS = [
  { label: "周日", value: "0" },
  { label: "周一", value: "1" },
  { label: "周二", value: "2" },
  { label: "周三", value: "3" },
  { label: "周四", value: "4" },
  { label: "周五", value: "5" },
  { label: "周六", value: "6" },
]
const TIME_OPTIONS = Array.from({ length: 48 }, (_, index) => {
  const hour = Math.floor(index / 2)
  const minute = index % 2 === 0 ? "00" : "30"
  return `${String(hour).padStart(2, "0")}:${minute}`
})
const MONTH_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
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

function monthStart(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

function monthEnd(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999)
}

function addMonths(date: Date, count: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + count, 1)
}

function buildCalendarCells(month: Date) {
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

function formatDateTime(value: string | null): string {
  if (!value) return "未安排"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "—"
  return DATE_TIME_FORMATTER.format(date)
}

function describeCron(cron: string): string {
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

function initialForm(task: ScheduledTaskData | null): ScheduledTaskFormState {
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

function toPayload(
  form: ScheduledTaskFormState,
  isEditing: false,
  timezone: string,
): ScheduledTaskCreatePayload
function toPayload(
  form: ScheduledTaskFormState,
  isEditing: true,
  timezone: string,
  expirationTouched: boolean,
): ScheduledTaskUpdatePayload
function toPayload(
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

function groupOccurrences(items: ScheduledTaskCalendarItemData[]) {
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

export function ScheduledTasksPage() {
  const {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      // 窄屏传实时 sidebarMode 的理由同 KnowledgeBasesPage：受控值不同步会让
      // 侧栏塌成不可用窄缝、汉堡按钮不出现。
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
        <div className="mx-auto flex w-full max-w-7xl flex-col px-6 py-8">
          <ScheduledTasksContent />
        </div>
      </main>
    </UnifiedShell>
  )
}

function ScheduledTasksContent() {
  const [tab, setTab] = useState<ScheduledTab>("calendar")
  const [editingTask, setEditingTask] = useState<ScheduledTaskData | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)

  const openNewTask = () => {
    setEditingTask(null)
    setDialogOpen(true)
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[hsl(var(--border))] pb-4">
        <div>
          <h1 className="text-2xl font-semibold">定时任务</h1>
          <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
            查看自动运行计划和即将触发的任务。
          </p>
        </div>
        <button
          type="button"
          onClick={openNewTask}
          className="inline-flex items-center gap-2 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
        >
          <Plus size={16} />
          新建定时任务
        </button>
      </div>

      <div className="mt-6 flex flex-1 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <nav className="flex w-44 shrink-0 flex-col gap-0.5 border-r border-[hsl(var(--border))] p-2">
          <TabButton
            icon={<CalendarDays size={14} />}
            label="日历"
            active={tab === "calendar"}
            onClick={() => setTab("calendar")}
          />
          <TabButton
            icon={<ListTodo size={14} />}
            label="任务列表"
            active={tab === "tasks"}
            onClick={() => setTab("tasks")}
          />
        </nav>
        {/* 壳层已经提供了 <main> 滚动容器，这里再用 <main> 会让辅助技术看到两个
            main landmark（HTML-AAM 无条件映射 role=main），与其它壳内页面一致用 div。 */}
        <div className="min-h-[calc(100vh-14rem)] flex-1 overflow-hidden">
          {tab === "calendar" ? (
            <CalendarView onCreate={openNewTask} />
          ) : (
            <TasksView
              onCreate={openNewTask}
              onEdit={(task) => {
                setEditingTask(task)
                setDialogOpen(true)
              }}
            />
          )}
        </div>
      </div>
      {dialogOpen ? (
        <ScheduledTaskDialog
          key={editingTask?.id ?? "new"}
          task={editingTask}
          onClose={() => setDialogOpen(false)}
        />
      ) : null}
    </>
  )
}

function TabButton({
  icon,
  label,
  active,
  onClick,
}: {
  icon: React.ReactNode
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
        active
          ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
          : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))/0.6] hover:text-[hsl(var(--foreground))]"
      }`}
    >
      {icon}
      {label}
    </button>
  )
}

function CalendarView({ onCreate }: { onCreate: () => void }) {
  const [visibleMonth, setVisibleMonth] = useState(() => monthStart(new Date()))
  const monthRange = useMemo(
    () => ({
      from: monthStart(visibleMonth).toISOString(),
      to: monthEnd(visibleMonth).toISOString(),
    }),
    [visibleMonth],
  )
  const cells = useMemo(() => buildCalendarCells(visibleMonth), [visibleMonth])
  const calendarQuery = useQuery({
    queryKey: ["scheduled-tasks", "calendar", monthRange.from, monthRange.to],
    queryFn: () => scheduledTasksApi.getScheduledTaskCalendar(monthRange),
  })
  const occurrencesByDay = useMemo(
    () => groupOccurrences(calendarQuery.data ?? []),
    [calendarQuery.data],
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-5 py-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-md p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            onClick={() => setVisibleMonth((current) => addMonths(current, -1))}
            aria-label="上个月"
          >
            <ChevronLeft size={16} />
          </button>
          <div className="min-w-36 text-center text-base font-semibold">
            {MONTH_FORMATTER.format(visibleMonth)}
          </div>
          <button
            type="button"
            className="rounded-md p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            onClick={() => setVisibleMonth((current) => addMonths(current, 1))}
            aria-label="下个月"
          >
            <ChevronRight size={16} />
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium hover:bg-[hsl(var(--accent))]"
            onClick={() => setVisibleMonth(monthStart(new Date()))}
          >
            今天
          </button>
          <button
            type="button"
            onClick={onCreate}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
          >
            <Plus size={12} />
            新建定时任务
          </button>
        </div>
      </div>

      <div className="grid grid-cols-7 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.3]">
        {WEEK_DAYS.map((day) => (
          <div
            key={day}
            className="border-r border-[hsl(var(--border))] px-3 py-2 text-center text-xs font-medium text-[hsl(var(--muted-foreground))] last:border-r-0"
          >
            {day}
          </div>
        ))}
      </div>

      <div className="grid flex-1 grid-cols-7 grid-rows-6 overflow-hidden">
        {cells.map((cell) => {
          const entries = occurrencesByDay.get(cell.key) ?? []
          return (
            <div
              key={cell.key}
              className={`min-h-24 overflow-hidden border-r border-b border-[hsl(var(--border))] p-2 last:border-r-0 ${
                cell.inMonth ? "bg-[hsl(var(--card))]" : "bg-[hsl(var(--muted))/0.25]"
              }`}
            >
              <div className="mb-1 flex justify-end">
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-full text-xs tabular-nums ${
                    cell.isToday
                      ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                      : cell.inMonth
                        ? "text-[hsl(var(--foreground))]"
                        : "text-[hsl(var(--muted-foreground))]"
                  }`}
                >
                  {cell.date.getDate()}
                </span>
              </div>
              <div className="space-y-1">
                {entries.slice(0, 3).map((entry) => (
                  <div
                    key={`${entry.taskId}-${entry.time}`}
                    className="truncate rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]"
                    title={`${entry.time} ${entry.title}`}
                  >
                    <span className="mr-1 tabular-nums opacity-90">{entry.time}</span>
                    {entry.title}
                  </div>
                ))}
                {entries.length > 3 ? (
                  <div className="px-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                    还有 {entries.length - 3} 项
                  </div>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      {calendarQuery.isLoading ? (
        <StatusLine icon={<Loader2 className="h-3 w-3 animate-spin" />} text="加载日历中..." />
      ) : null}
      {calendarQuery.isError ? <StatusLine text="日历加载失败，请稍后重试。" tone="error" /> : null}
    </div>
  )
}

function TasksView({
  onCreate,
  onEdit,
}: {
  onCreate: () => void
  onEdit: (task: ScheduledTaskData) => void
}) {
  const queryClient = useQueryClient()
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const tasksQuery = useQuery({
    queryKey: ["scheduled-tasks", "list"],
    queryFn: scheduledTasksApi.listScheduledTasks,
  })
  const toggleMutation = useMutation({
    mutationFn: (task: ScheduledTaskData) =>
      task.enabled
        ? scheduledTasksApi.stopScheduledTask(task.id)
        : scheduledTasksApi.startScheduledTask(task.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] })
    },
    onError: (error: Error) => {
      toast.error(error.message || "任务状态更新失败")
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => scheduledTasksApi.deleteScheduledTask(id),
    onSuccess: () => {
      setConfirmDeleteId(null)
      void queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] })
    },
    onError: (error: Error) => {
      toast.error(error.message || "任务删除失败")
    },
  })
  const tasks = tasksQuery.data ?? []

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-start justify-between gap-4 border-b border-[hsl(var(--border))] px-5 py-4">
        <div>
          <div className="text-sm font-semibold">全部任务</div>
          <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            管理每个自动运行计划的启用状态和下次触发时间。
          </div>
        </div>
        <button
          type="button"
          onClick={onCreate}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
        >
          <Plus size={12} />
          新建定时任务
        </button>
      </div>

      {tasksQuery.isLoading ? (
        <StatusLine icon={<Loader2 className="h-3 w-3 animate-spin" />} text="加载任务中..." />
      ) : null}
      {tasksQuery.isError ? <StatusLine text="任务加载失败，请稍后重试。" tone="error" /> : null}
      {!tasksQuery.isLoading && tasks.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
          还没有定时任务。
        </div>
      ) : null}

      {tasks.length > 0 ? (
        <div className="overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-[hsl(var(--card))] text-xs text-[hsl(var(--muted-foreground))]">
              <tr className="border-b border-[hsl(var(--border))]">
                <th className="px-5 py-3 text-left font-medium">任务</th>
                <th className="px-4 py-3 text-left font-medium">周期</th>
                <th className="px-4 py-3 text-left font-medium">下次触发</th>
                <th className="px-4 py-3 text-left font-medium">状态</th>
                <th className="px-5 py-3 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => {
                const isConfirming = confirmDeleteId === task.id
                return (
                  <Fragment key={task.id}>
                    <tr
                      className="group border-b border-[hsl(var(--border))] last:border-b-0 hover:bg-[hsl(var(--accent))/0.35]"
                    >
                      {isConfirming ? (
                        <td colSpan={5} className="bg-[hsl(var(--swf-danger-soft))] px-5 py-3">
                          <div className="flex items-center gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm text-[hsl(var(--foreground))]">
                                确认删除「{task.title}」？
                              </div>
                              <div className="truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                                删除后会同时移除运行记录。
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => deleteMutation.mutate(task.id)}
                              disabled={deleteMutation.isPending}
                              className="shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50 bg-[hsl(var(--swf-danger))] text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:opacity-90"
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                            >
                              取消
                            </button>
                          </div>
                        </td>
                      ) : (
                        <>
                          <td className="max-w-md px-5 py-4">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTaskId(expandedTaskId === task.id ? null : task.id)
                              }
                              className="flex min-w-0 items-center gap-2 text-left"
                            >
                              {expandedTaskId === task.id ? (
                                <ChevronUp
                                  size={14}
                                  className="shrink-0 text-[hsl(var(--muted-foreground))]"
                                />
                              ) : (
                                <ChevronDown
                                  size={14}
                                  className="shrink-0 text-[hsl(var(--muted-foreground))]"
                                />
                              )}
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-[hsl(var(--foreground))]">
                                  {task.title}
                                </span>
                                <span className="mt-1 block truncate text-xs text-[hsl(var(--muted-foreground))]">
                                  {task.timezone}
                                </span>
                              </span>
                            </button>
                          </td>
                          <td className="px-4 py-4 text-[hsl(var(--foreground))]">
                            {describeCron(task.cron)}
                          </td>
                          <td className="px-4 py-4 text-[hsl(var(--muted-foreground))]">
                            {formatDateTime(task.next_run_at)}
                          </td>
                          <td className="px-4 py-4">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={task.enabled}
                              disabled={toggleMutation.isPending}
                              onClick={() => toggleMutation.mutate(task)}
                              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                                task.enabled
                                  ? "bg-[hsl(var(--primary))]"
                                  : "bg-[hsl(var(--muted))]"
                              }`}
                            >
                              <span
                                className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                                  task.enabled ? "translate-x-5" : "translate-x-0.5"
                                }`}
                              />
                            </button>
                          </td>
                          <td className="px-5 py-4">
                            <div className="flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                              <button
                                type="button"
                                onClick={() => onEdit(task)}
                                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                                aria-label={`编辑 ${task.title}`}
                                title="编辑"
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleMutation.mutate(task)}
                                disabled={toggleMutation.isPending}
                                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
                                aria-label={task.enabled ? `停止 ${task.title}` : `启动 ${task.title}`}
                                title={task.enabled ? "停止" : "启动"}
                              >
                                {task.enabled ? <Square size={14} /> : <PlayCircle size={14} />}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(task.id)}
                                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--swf-danger))]"
                                aria-label={`删除 ${task.title}`}
                                title="删除"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </>
                      )}
                    </tr>
                    {expandedTaskId === task.id && !isConfirming ? (
                      <tr className="border-b border-[hsl(var(--border))]">
                        <td colSpan={5} className="bg-[hsl(var(--muted))/0.18] px-5 py-4">
                          <TaskRuns taskId={task.id} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}

interface ScheduledTaskFormState {
  title: string
  schedule: ScheduleDraft
  hasExpiration: boolean
  expiresDate: string
  prompt: string
  skipConfirmations: boolean
  model: string
}

type SaveScheduledTaskPayload =
  | { mode: "create"; payload: ScheduledTaskCreatePayload }
  | { mode: "update"; taskId: string; payload: ScheduledTaskUpdatePayload }

function ScheduledTaskDialog({
  task,
  onClose,
}: {
  task: ScheduledTaskData | null
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [form, setForm] = useState(() => initialForm(task))
  const [expirationTouched, setExpirationTouched] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const isEditing = Boolean(task)
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"
  const payloadTimezone = task?.timezone ?? browserTimezone
  const saveMutation = useMutation({
    mutationFn: (input: SaveScheduledTaskPayload) =>
      input.mode === "update"
        ? scheduledTasksApi.updateScheduledTask(input.taskId, input.payload)
        : scheduledTasksApi.createScheduledTask(input.payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] })
      onClose()
    },
    onError: (error: Error) => {
      setFormError(error.message || "保存失败")
    },
  })

  const submit = () => {
    if (!form.title.trim()) {
      setFormError("请填写标题")
      return
    }
    if (!form.prompt.trim()) {
      setFormError("请填写提示词")
      return
    }
    setFormError(null)
    if (task) {
      saveMutation.mutate({
        mode: "update",
        taskId: task.id,
        payload: toPayload(form, true, payloadTimezone, expirationTouched),
      })
    } else {
      saveMutation.mutate({ mode: "create", payload: toPayload(form, false, payloadTimezone) })
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] w-full max-w-xl flex-col gap-0 overflow-hidden p-0 text-[hsl(var(--foreground))]"
        showCloseButton={false}
        // 表单可能有未保存的标题/提示词/排期，点击外部或按 Esc 意外关掉会丢失
        // 输入——之前手写的遮罩本来就没接这两种隐式关闭，只能靠头部/底部的
        // 显式按钮关闭，这里保持原有行为，不能让 Radix 默认的隐式关闭生效。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-6 py-4">
          <DialogTitle className="text-base font-semibold">
            {isEditing ? "编辑定时任务" : "新建定时任务"}
          </DialogTitle>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <DarkField label="标题">
            <input
              type="text"
              aria-label="定时任务标题"
              value={form.title}
              onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
              className="h-10 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-sm text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))]"
              placeholder="例如：发送周度市场简报"
            />
          </DarkField>

          <DarkField label="周期">
            <SchedulePicker
              value={form.schedule}
              onChange={(schedule) => setForm((current) => ({ ...current, schedule }))}
            />
          </DarkField>

          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm text-[hsl(var(--foreground))]">
              <input
                type="checkbox"
                aria-label="设置过期日期"
                checked={form.hasExpiration}
                onChange={(event) => {
                  setExpirationTouched(true)
                  setForm((current) => ({ ...current, hasExpiration: event.target.checked }))
                }}
                className="h-4 w-4 rounded border-[hsl(var(--border))] bg-[hsl(var(--background))]"
              />
              设置过期日期
            </label>
            {form.hasExpiration ? (
              <input
                type="date"
                aria-label="过期日期"
                value={form.expiresDate}
                onChange={(event) => {
                  setExpirationTouched(true)
                  setForm((current) => ({ ...current, expiresDate: event.target.value }))
                }}
                className="h-10 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-sm text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
              />
            ) : null}
          </div>

          <DarkField label="提示词">
            <textarea
              aria-label="任务提示词"
              value={form.prompt}
              onChange={(event) => setForm((current) => ({ ...current, prompt: event.target.value }))}
              className="min-h-32 w-full resize-y rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm leading-6 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))]"
              placeholder="任务触发时希望助手做什么？"
            />
          </DarkField>

          <div className="flex items-center justify-between gap-4 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.4] px-4 py-3">
            <div>
              <div className="text-sm font-medium">跳过确认</div>
              <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                发送、发布或提交前无需人工确认。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="跳过确认"
              aria-checked={form.skipConfirmations}
              onClick={() =>
                setForm((current) => ({
                  ...current,
                  skipConfirmations: !current.skipConfirmations,
                }))
              }
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                form.skipConfirmations
                  ? "bg-[hsl(var(--primary))]"
                  : "bg-[hsl(var(--muted))]"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                  form.skipConfirmations ? "translate-x-5" : "translate-x-0.5"
                }`}
              />
            </button>
          </div>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.4] px-4 py-3 text-sm font-medium text-[hsl(var(--foreground))]">
              高级设置
              {advancedOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </CollapsibleTrigger>
            <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
              <div className="mt-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.4] p-4">
                <DarkField label="模型">
                  <input
                    type="text"
                    aria-label="任务模型"
                    value={form.model}
                    onChange={(event) =>
                      setForm((current) => ({ ...current, model: event.target.value }))
                    }
                    className="h-10 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-sm text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))]"
                    placeholder="默认"
                  />
                </DarkField>
              </div>
            </CollapsibleContent>
          </Collapsible>

          {formError ? <div className="text-sm text-[hsl(var(--swf-danger))]">{formError}</div> : null}
        </div>

        <div className="flex justify-end gap-3 border-t border-[hsl(var(--border))] px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={saveMutation.isPending}
            className="rounded-md px-4 py-2 text-sm font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={saveMutation.isPending}
            className="inline-flex items-center gap-2 rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-semibold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-60"
          >
            {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            保存
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function DarkField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="text-sm font-medium text-[hsl(var(--foreground))]">{label}</div>
      {children}
    </div>
  )
}

function SchedulePicker({
  value,
  onChange,
}: {
  value: ScheduleDraft
  onChange: (value: ScheduleDraft) => void
}) {
  const selectClass =
    "h-10 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-sm text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
  if (value.kind === "custom") {
    return (
      <div className="flex gap-2">
        <input
          type="text"
          aria-label="自定义 cron 表达式"
          value={value.rawCron}
          readOnly
          className="h-10 min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 font-mono text-sm text-[hsl(var(--muted-foreground))] outline-none"
        />
        <button
          type="button"
          onClick={() => onChange({ kind: "daily", day: "1", time: "08:00" })}
          className="h-10 shrink-0 rounded-md border border-[hsl(var(--border))] px-3 text-sm font-medium text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
        >
          替换为预设
        </button>
      </div>
    )
  }

  return (
    <div className="grid grid-cols-3 gap-2">
      <select
        aria-label="重复周期"
        value={value.kind}
        onChange={(event) =>
          onChange({
            kind: event.target.value as ScheduleKind,
            day: event.target.value === "weekly" ? "1" : "1",
            time: value.time,
          })
        }
        className={selectClass}
      >
        <option value="daily">每天</option>
        <option value="weekly">每周</option>
        <option value="monthly">每月</option>
      </select>
      {value.kind === "daily" ? (
        <div />
      ) : (
        <select
          aria-label={value.kind === "weekly" ? "每周执行日" : "每月执行日"}
          value={value.day}
          onChange={(event) => onChange({ ...value, day: event.target.value })}
          className={selectClass}
        >
          {value.kind === "weekly"
            ? WEEK_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))
            : Array.from({ length: 31 }, (_, index) => {
                const day = index + 1
                return (
                  <option key={day} value={String(day)}>
                    {day} 号
                  </option>
                )
              })}
        </select>
      )}
      <select
        aria-label="执行时间"
        value={TIME_OPTIONS.includes(value.time) ? value.time : ""}
        onChange={(event) => onChange({ ...value, time: event.target.value })}
        className={selectClass}
      >
        {!TIME_OPTIONS.includes(value.time) ? <option value={value.time}>{value.time}</option> : null}
        {TIME_OPTIONS.map((time) => (
          <option key={time} value={time}>
            {time}
          </option>
        ))}
      </select>
    </div>
  )
}

function TaskRuns({ taskId }: { taskId: string }) {
  const [, navigate] = useLocation()
  const runsQuery = useQuery({
    queryKey: ["scheduled-tasks", taskId, "runs"],
    queryFn: () => scheduledTasksApi.listScheduledTaskRuns(taskId),
  })
  const runs = runsQuery.data ?? []

  if (runsQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
        <Loader2 className="h-3 w-3 animate-spin" />
        加载运行记录中...
      </div>
    )
  }
  if (runsQuery.isError) {
    return <div className="text-xs text-[hsl(var(--swf-danger))]">运行记录加载失败，请稍后重试。</div>
  }
  if (runs.length === 0) {
    return <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无运行记录。</div>
  }

  return (
    <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <table className="w-full text-xs">
        <thead className="bg-[hsl(var(--muted))/0.3] text-[hsl(var(--muted-foreground))]">
          <tr>
            <th className="px-3 py-2 text-left font-medium">状态</th>
            <th className="px-3 py-2 text-left font-medium">触发时间</th>
            <th className="px-3 py-2 text-left font-medium">结束时间</th>
            <th className="px-3 py-2 text-left font-medium">会话</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run: ScheduledTaskRunData) => (
            <tr
              key={run.id}
              className="border-t border-[hsl(var(--border))] hover:bg-[hsl(var(--accent))/0.35]"
            >
              <td className="px-3 py-2">
                <RunStatus status={run.status} />
              </td>
              <td className="px-3 py-2 text-[hsl(var(--muted-foreground))]">
                {formatDateTime(run.triggered_at)}
              </td>
              <td className="px-3 py-2 text-[hsl(var(--muted-foreground))]">
                {formatDateTime(run.finished_at)}
              </td>
              <td className="px-3 py-2">
                {run.session_id ? (
                  <button
                    type="button"
                    onClick={() => navigate(`/chat/${run.session_id}`)}
                    className="text-[hsl(var(--primary))] hover:underline"
                  >
                    打开会话
                  </button>
                ) : (
                  <span className="text-[hsl(var(--muted-foreground))]">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function RunStatus({ status }: { status: string }) {
  const tone =
    status === "completed"
      ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
      : status === "failed"
        ? "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
        : status === "running"
          ? "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
          : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
  return <span className={`rounded-full px-2 py-0.5 ${tone}`}>{status}</span>
}

function StatusLine({
  icon,
  text,
  tone = "muted",
}: {
  icon?: React.ReactNode
  text: string
  tone?: "muted" | "error"
}) {
  return (
    <div
      className={`flex items-center gap-2 border-t border-[hsl(var(--border))] px-5 py-3 text-xs ${
        tone === "error" ? "text-[hsl(var(--swf-danger))]" : "text-[hsl(var(--muted-foreground))]"
      }`}
    >
      {icon}
      {text}
    </div>
  )
}

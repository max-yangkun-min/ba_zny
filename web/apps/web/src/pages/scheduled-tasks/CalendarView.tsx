import { scheduledTasksApi } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { useQuery } from "@tanstack/react-query"
import { ChevronLeft, ChevronRight, Loader2, Plus } from "lucide-react"
import { useMemo, useState } from "react"
import {
  addMonths,
  buildCalendarCells,
  groupOccurrences,
  MONTH_FORMATTER,
  monthEnd,
  monthStart,
  WEEK_DAYS,
} from "./schedule-utils"
import { StatusLine } from "./StatusLine"

export function CalendarView({ onCreate }: { onCreate: () => void }) {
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
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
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
            className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setVisibleMonth((current) => addMonths(current, 1))}
            aria-label="下个月"
          >
            <ChevronRight size={16} />
          </button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent"
            onClick={() => setVisibleMonth(monthStart(new Date()))}
          >
            今天
          </Button>
          <Button
            type="button"
            onClick={onCreate}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus size={12} />
            新建定时任务
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-7 border-b border-border bg-[hsl(var(--muted))/0.3]">
        {WEEK_DAYS.map((day) => (
          <div
            key={day}
            className="border-r border-border px-3 py-2 text-center text-xs font-medium text-muted-foreground last:border-r-0"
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
              className={`min-h-24 overflow-hidden border-r border-b border-border p-2 last:border-r-0 ${
                cell.inMonth ? "bg-card" : "bg-[hsl(var(--muted))/0.25]"
              }`}
            >
              <div className="mb-1 flex justify-end">
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-full text-xs tabular-nums ${
                    cell.isToday
                      ? "bg-primary text-primary-foreground"
                      : cell.inMonth
                        ? "text-foreground"
                        : "text-muted-foreground"
                  }`}
                >
                  {cell.date.getDate()}
                </span>
              </div>
              <div className="space-y-1">
                {entries.slice(0, 3).map((entry) => (
                  <div
                    key={`${entry.taskId}-${entry.time}`}
                    className="truncate rounded-md border border-border bg-muted px-2 py-1 text-[11px] leading-4 text-muted-foreground"
                    title={`${entry.time} ${entry.title}`}
                  >
                    <span className="mr-1 tabular-nums opacity-90">{entry.time}</span>
                    {entry.title}
                  </div>
                ))}
                {entries.length > 3 ? (
                  <div className="px-1 text-[11px] text-muted-foreground">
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

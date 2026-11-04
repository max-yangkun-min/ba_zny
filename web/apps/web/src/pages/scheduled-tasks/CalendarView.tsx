import { scheduledTasksApi } from "@/agent"
import { useIsMobile } from "@/hooks/use-is-mobile"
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

/**
 * 月历。手机宽度下七列放不下文字条目：格子里只标圆点，当月安排另在月历下面按天列出。
 */
export function CalendarView({ onCreate }: { onCreate: () => void }) {
  const isMobile = useIsMobile()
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
    refetchInterval: 10_000,
  })
  const occurrencesByDay = useMemo(
    () => groupOccurrences(calendarQuery.data ?? []),
    [calendarQuery.data],
  )

  return (
    <div className={`flex flex-col ${isMobile ? "" : "h-full overflow-hidden"}`}>
      <div
        className={`flex items-center justify-between gap-3 border-b border-border ${
          isMobile ? "px-3 py-3" : "px-5 py-4"
        }`}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setVisibleMonth((current) => addMonths(current, -1))}
            aria-label="上个月"
          >
            <ChevronLeft size={16} />
          </button>
          <div className={`text-center text-base font-semibold ${isMobile ? "min-w-24" : "min-w-36"}`}>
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
          {/* 手机宽度下这一行放不下，页头已有同一个按钮 */}
          {isMobile ? null : (
            <Button
              type="button"
              onClick={onCreate}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus size={12} />
              新建定时任务
            </Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-7 border-b border-border bg-[hsl(var(--muted))/0.3]">
        {WEEK_DAYS.map((day) => (
          <div
            key={day}
            className={`border-r border-border py-2 text-center text-xs font-medium text-muted-foreground last:border-r-0 ${
              isMobile ? "" : "px-3"
            }`}
          >
            {day}
          </div>
        ))}
      </div>

      <div className={`grid grid-cols-7 ${isMobile ? "" : "flex-1 grid-rows-6 overflow-hidden"}`}>
        {cells.map((cell) => {
          const entries = occurrencesByDay.get(cell.key) ?? []
          return (
            <div
              key={cell.key}
              className={`overflow-hidden border-r border-b border-border last:border-r-0 ${
                isMobile ? "min-h-12 p-1" : "min-h-24 p-2"
              } ${cell.inMonth ? "bg-card" : "bg-[hsl(var(--muted))/0.25]"}`}
            >
              <div className={`mb-1 flex ${isMobile ? "justify-center" : "justify-end"}`}>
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
              {isMobile ? (
                <div className="flex justify-center gap-0.5">
                  {entries.slice(0, 3).map((entry) => (
                    <span
                      key={`${entry.taskId}-${entry.time}`}
                      className="h-1.5 w-1.5 rounded-full bg-primary"
                    />
                  ))}
                </div>
              ) : (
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
              )}
            </div>
          )
        })}
      </div>

      {isMobile && calendarQuery.isSuccess ? (
        <MonthAgenda cells={cells} occurrencesByDay={occurrencesByDay} />
      ) : null}

      {calendarQuery.isLoading ? (
        <StatusLine icon={<Loader2 className="h-3 w-3 animate-spin" />} text="加载日历中..." />
      ) : null}
      {calendarQuery.isError ? <StatusLine text="日历加载失败，请稍后重试。" tone="error" /> : null}
    </div>
  )
}

const AGENDA_DAY_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  month: "long",
  day: "numeric",
  weekday: "short",
})

/** 手机宽度下月历格子里放不下文字，本月每天的安排按天列在月历下面。 */
function MonthAgenda({
  cells,
  occurrencesByDay,
}: {
  cells: ReturnType<typeof buildCalendarCells>
  occurrencesByDay: ReturnType<typeof groupOccurrences>
}) {
  const days = cells.filter((cell) => cell.inMonth && occurrencesByDay.has(cell.key))
  if (days.length === 0) {
    return <p className="px-4 py-6 text-center text-xs text-muted-foreground">本月没有要运行的任务。</p>
  }
  return (
    <ul className="divide-y divide-border">
      {days.map((cell) => (
        <li key={cell.key} className="px-4 py-3">
          <div className="text-xs font-medium text-muted-foreground">
            {AGENDA_DAY_FORMATTER.format(cell.date)}
          </div>
          <ul className="mt-1.5 space-y-1">
            {(occurrencesByDay.get(cell.key) ?? []).map((entry) => (
              <li key={`${entry.taskId}-${entry.time}`} className="flex gap-2 text-sm">
                <span className="shrink-0 tabular-nums text-muted-foreground">{entry.time}</span>
                <span className="min-w-0 truncate">{entry.title}</span>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  )
}

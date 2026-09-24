import { Button } from "@blade-hq/ui/composites/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { SCHEDULED_SELECT_TRIGGER_CLASS } from "./control-classes"
import { type ScheduleDraft, type ScheduleKind, TIME_OPTIONS, WEEK_OPTIONS } from "./schedule-utils"

export function SchedulePicker({
  value,
  onChange,
}: {
  value: ScheduleDraft
  onChange: (value: ScheduleDraft) => void
}) {
  if (value.kind === "custom") {
    return (
      <div className="flex gap-2">
        <input
          type="text"
          aria-label="自定义 cron 表达式"
          value={value.rawCron}
          readOnly
          className="h-10 min-w-0 flex-1 rounded-md border border-border bg-background px-3 font-mono text-sm text-muted-foreground outline-none"
        />
        <Button
          type="button"
          onClick={() => onChange({ kind: "daily", day: "1", time: "08:00" })}
          className="h-10 shrink-0 rounded-md border border-border px-3 text-sm font-medium text-foreground hover:bg-accent"
        >
          替换为预设
        </Button>
      </div>
    )
  }

  return (
    <div className="grid grid-cols-3 gap-2">
      <Select
        value={value.kind}
        onValueChange={(kind) =>
          onChange({
            kind: kind as ScheduleKind,
            day: kind === "weekly" ? "1" : "1",
            time: value.time,
          })
        }
      >
        <SelectTrigger aria-label="重复周期" className={SCHEDULED_SELECT_TRIGGER_CLASS}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="daily">每天</SelectItem>
          <SelectItem value="weekly">每周</SelectItem>
          <SelectItem value="monthly">每月</SelectItem>
        </SelectContent>
      </Select>
      {value.kind === "daily" ? (
        <div />
      ) : (
        <Select value={value.day} onValueChange={(day) => onChange({ ...value, day })}>
          <SelectTrigger
            aria-label={value.kind === "weekly" ? "每周执行日" : "每月执行日"}
            className={SCHEDULED_SELECT_TRIGGER_CLASS}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {value.kind === "weekly"
              ? WEEK_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))
              : Array.from({ length: 31 }, (_, index) => {
                  const day = index + 1
                  return (
                    <SelectItem key={day} value={String(day)}>
                      {day} 号
                    </SelectItem>
                  )
                })}
          </SelectContent>
        </Select>
      )}
      {/* 已有任务的时间可能不在半小时刻度上（例如 08:15），这时把它作为额外一项放在最前面，
          保证下拉框仍显示任务当前的时间。 */}
      <Select value={value.time} onValueChange={(time) => onChange({ ...value, time })}>
        <SelectTrigger aria-label="执行时间" className={SCHEDULED_SELECT_TRIGGER_CLASS}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {!TIME_OPTIONS.includes(value.time) ? (
            <SelectItem value={value.time}>{value.time}</SelectItem>
          ) : null}
          {TIME_OPTIONS.map((time) => (
            <SelectItem key={time} value={time}>
              {time}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

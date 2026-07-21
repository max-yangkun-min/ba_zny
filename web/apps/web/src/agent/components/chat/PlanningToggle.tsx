import { Lightbulb } from "lucide-react"

interface PlanningToggleProps {
  enabled: boolean
  onChange: (enabled: boolean) => void
  disabled?: boolean
}

export function PlanningToggle({ enabled, onChange, disabled }: PlanningToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={enabled ? "关闭规划模式" : "开启规划模式"}
      title="规划模式：先梳理任务步骤和计划、与你确认后再执行，适合较复杂的任务"
      onClick={() => onChange(!enabled)}
      disabled={disabled}
      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className="flex items-center gap-2">
        <Lightbulb size={14} className="text-[#F97316]" aria-hidden="true" />
        规划模式
      </span>
      <span className="flex items-center gap-2">
        <span className="text-[10px] text-[hsl(var(--muted-foreground))]">{enabled ? "开" : "关"}</span>
        <span
          className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
            enabled ? "justify-end bg-[hsl(var(--primary))]" : "justify-start bg-[hsl(var(--muted))]"
          }`}
          aria-hidden="true"
        >
          <span className="h-3 w-3 rounded-full bg-[hsl(var(--background))] shadow-sm" />
        </span>
      </span>
    </button>
  )
}

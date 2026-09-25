import { reasoningLevelLabel } from "./lib/reasoning-levels"
import { Brain } from "lucide-react"
import { chatTone } from "../chat/chat-theme"

interface ReasoningModeSelectProps {
  level: string
  levels: string[]
  disabled?: boolean
  disabledReason?: string
  onChange: (level: string) => void
}

export function ReasoningModeSelect({
  level,
  levels,
  disabled,
  disabledReason,
  onChange,
}: ReasoningModeSelectProps) {
  return (
    <label className="flex w-full flex-col gap-1 px-3 py-2">
      <span className="flex w-full items-center gap-2">
        <Brain size={14} className={`shrink-0 ${chatTone("reasoning").text}`} aria-hidden="true" />
        <span className="shrink-0">思考模式</span>
        <select
          value={level}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          aria-label="思考模式"
          title="选择思考档位。档位越高，模型思考越深入，但响应可能更慢"
          className="ml-auto h-6 min-w-20 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-1.5 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {levels.map((item) => (
            <option key={item} value={item}>
              {reasoningLevelLabel(item)}
            </option>
          ))}
        </select>
      </span>
      {disabled && disabledReason ? (
        <span className="pl-[22px] text-xs text-[hsl(var(--muted-foreground))]">
          {disabledReason}
        </span>
      ) : null}
    </label>
  )
}

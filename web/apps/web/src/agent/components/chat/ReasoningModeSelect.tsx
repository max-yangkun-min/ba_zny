import { reasoningLevelLabel } from "../../lib/reasoning-levels"
import { Brain } from "lucide-react"
import { useChatTone } from "./chat-theme"

interface ReasoningModeSelectProps {
  level: string
  levels: string[]
  disabled?: boolean
  onChange: (level: string) => void
}

export function ReasoningModeSelect({
  level,
  levels,
  disabled,
  onChange,
}: ReasoningModeSelectProps) {
  const reasoningTone = useChatTone("reasoning")
  return (
    <label className="flex w-full items-center gap-2 px-3 py-2">
      <Brain size={14} className={`shrink-0 ${reasoningTone.text}`} aria-hidden="true" />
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
    </label>
  )
}

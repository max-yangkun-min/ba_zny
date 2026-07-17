import { Brain } from "lucide-react"

interface ThinkingToggleProps {
  enabled: boolean
  onChange: (enabled: boolean) => void
  disabled?: boolean
}

export function ThinkingToggle({ enabled, onChange, disabled }: ThinkingToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={enabled ? "关闭思考模式" : "开启思考模式"}
      title="思考模式：让模型在回答前进行更深入的推理，结果更严谨，但响应会更慢"
      onClick={() => onChange(!enabled)}
      disabled={disabled}
      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className="flex items-center gap-2">
        <Brain size={14} aria-hidden="true" />
        思考模式
      </span>
      <span className="flex items-center gap-2">
        <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
          {enabled ? "开" : "关"}
        </span>
        <span
          className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
            enabled
              ? "justify-end bg-[hsl(var(--primary))]"
              : "justify-start bg-[hsl(var(--muted))]"
          }`}
          aria-hidden="true"
        >
          <span className="h-3 w-3 rounded-full bg-[hsl(var(--background))] shadow-sm" />
        </span>
      </span>
    </button>
  )
}

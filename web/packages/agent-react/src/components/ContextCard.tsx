import {
  getContextDisplayState,
  type ContextProjectionData,
} from "@blade-hq/agent-client"
import { ChevronDown, Layers3 } from "lucide-react"

export interface ContextCardProps {
  context: ContextProjectionData
  className?: string
}

/** Business-facing Context summary. Native details keeps every card collapsed by default. */
export function ContextCard({ context, className }: ContextCardProps) {
  const display = getContextDisplayState(context)
  return (
    <details
      className={`blade-chat-context-card group rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm ${className ?? ""}`}
    >
      <summary className="blade-chat-context-summary flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
        <Layers3
          size={15}
          className="blade-chat-context-icon shrink-0 text-[hsl(var(--muted-foreground))]"
          aria-hidden="true"
        />
        <span className="blade-chat-context-copy min-w-0 flex-1">
          <span className="blade-chat-context-title block font-medium text-[hsl(var(--foreground))]">
            {display.title}
          </span>
          <span className="blade-chat-context-status block truncate text-xs text-[hsl(var(--muted-foreground))]">
            {display.summary}
          </span>
        </span>
        <ChevronDown
          size={14}
          className="blade-chat-context-chevron shrink-0 text-[hsl(var(--muted-foreground))] transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="blade-chat-context-detail border-t border-[hsl(var(--border))] px-3 py-2.5 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
        {display.detail}
      </div>
    </details>
  )
}

import {
  getContextDisplayState,
  type ContextProjectionData,
} from "@blade-hq/agent-client"
import { ChevronDown, Layers3 } from "lucide-react"

export function ContextCard({ context }: { context: ContextProjectionData }) {

  const display = getContextDisplayState(context)
  return (
    <details className="group overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
        <Layers3
          size={15}
          className="shrink-0 text-[hsl(var(--muted-foreground))]"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-[hsl(var(--foreground))]">
            {display.title}
          </span>
          <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">
            {display.summary}
          </span>
        </span>
        <ChevronDown
          size={14}
          className="shrink-0 text-[hsl(var(--muted-foreground))] transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="border-t border-[hsl(var(--border))] px-3 py-2.5 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
        {display.detail}
      </div>
    </details>
  )
}

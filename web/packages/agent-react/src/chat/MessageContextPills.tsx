import { Bookmark } from "lucide-react"
import type { ParsedTextContext } from "@blade-hq/agent-client/internal"

interface MessageContextPillsProps {
  contexts: ParsedTextContext[]
}

export function MessageContextPills({ contexts }: MessageContextPillsProps) {
  if (contexts.length === 0) return null

  return (
    <div className="flex flex-wrap gap-1.5">
      {contexts.map((ctx, index) => (
        <div
          key={`${ctx.label}:${index}`}
          className="flex shrink-0 items-center gap-1.5 rounded-full border border-[hsl(var(--primary)/0.25)] bg-[hsl(var(--primary)/0.1)] px-2.5 py-1 text-[11px] text-[hsl(var(--primary)/0.85)]"
          title={ctx.content}
        >
          <Bookmark size={12} className="shrink-0 text-[hsl(var(--primary)/0.65)]" />
          <span className="max-w-56 truncate">{ctx.label}</span>
        </div>
      ))}
    </div>
  )
}

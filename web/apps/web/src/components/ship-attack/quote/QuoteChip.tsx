import { X } from "lucide-react"
import type { QuoteRef } from "./quote-store"

interface Props {
  quote: QuoteRef
  onRemove: () => void
}

/**
 * ChatInput 上方的引用 chip（R4.3）。
 * 文案固定为 "步骤N · {section_label}"，hover 显示移除按钮。
 */
export function QuoteChip({ quote, onRemove }: Props) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--accent))] px-2 py-0.5 text-[10px] text-[hsl(var(--foreground))]">
      <span className="truncate max-w-[180px]">
        步骤{quote.step_number} · {quote.section_label}
      </span>
      <button
        type="button"
        onClick={onRemove}
        title="移除引用"
        className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
      >
        <X size={9} />
      </button>
    </span>
  )
}

import { FileText, MessageSquareQuote, X } from "lucide-react"
import type { QuoteRef } from "./quote-store"

interface Props {
  quote: QuoteRef
  onRemove: () => void
}

/**
 * ChatInput 上方的引用 chip（R4.6）。按 kind 分支显示：
 * - conclusion → 消息泡图标 + "步骤N · 结论"
 * - file       → 文件图标   + "步骤N · 文件: xxx"
 * 让用户在 chip 区一眼就能区分两类引用。
 */
export function QuoteChip({ quote, onRemove }: Props) {
  const isFile = quote.kind === "file"
  const Icon = isFile ? FileText : MessageSquareQuote
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--accent))] px-2 py-0.5 text-[10px] text-[hsl(var(--foreground))]">
      <Icon size={10} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
      <span className="truncate max-w-[200px]">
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

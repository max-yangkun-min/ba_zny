import { useQuoteDraftStore } from "./quote-store"
import { QuoteChip } from "./QuoteChip"
import { useState } from "react"

interface Props {
  sessionId: string
}

/**
 * 输入框 slotAboveTextarea 的引用 chip 列表。quotes 为空时 return null，
 * 避免占一行空间。
 */
export function QuoteChipList({ sessionId }: Props) {
  const quotes = useQuoteDraftStore((s) => s.drafts[sessionId])
  const remove = useQuoteDraftStore((s) => s.remove)
  const reorder = useQuoteDraftStore((s) => s.reorder)
  const [draggedId, setDraggedId] = useState<string | null>(null)

  if (!quotes || quotes.length === 0) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="已添加的引用，可拖动排序">
      {quotes.map((quote) => (
        <QuoteChip
          key={quote.id}
          quote={quote}
          onRemove={() => remove(sessionId, quote.id)}
          onDragStart={() => setDraggedId(quote.id)}
          onDragEnd={() => setDraggedId(null)}
          onDrop={() => { if (draggedId) reorder(sessionId, draggedId, quote.id); setDraggedId(null) }}
        />
      ))}
    </div>
  )
}

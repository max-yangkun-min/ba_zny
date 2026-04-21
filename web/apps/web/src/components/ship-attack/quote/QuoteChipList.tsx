import { useQuoteDraftStore } from "./quote-store"
import { QuoteChip } from "./QuoteChip"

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

  if (!quotes || quotes.length === 0) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {quotes.map((quote) => (
        <QuoteChip
          key={quote.id}
          quote={quote}
          onRemove={() => remove(sessionId, quote.id)}
        />
      ))}
    </div>
  )
}

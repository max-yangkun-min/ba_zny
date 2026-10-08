import { useMemo, useState } from "react"
import { TopicAddToChat } from "./TopicAddToChat"
import { topicButtonClass } from "./topic-utils"

const PAGE_LINES = 500

/** Bound mounted rows even when a small log contains hundreds of thousands of lines. */
export function TopicTextPreview({ text, onReference }: { text: string; onReference?: (text: string) => void }) {
  const lines = useMemo(() => text.split("\n"), [text])
  const [page, setPage] = useState(0)
  const pageCount = Math.ceil(lines.length / PAGE_LINES)
  const currentPage = Math.min(page, pageCount - 1)
  return <div className="space-y-2 [--hover-row-surface:hsl(var(--card))]">
    {pageCount > 1 ? <div className="flex items-center justify-between gap-2 text-xs">
      <button type="button" className={topicButtonClass} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</button>
      <span>{currentPage + 1} / {pageCount}</span>
      <button type="button" className={topicButtonClass} disabled={currentPage === pageCount - 1} onClick={() => setPage(currentPage + 1)}>下一页</button>
    </div> : null}
    {lines.slice(currentPage * PAGE_LINES, (currentPage + 1) * PAGE_LINES).map((line, index) => <div key={currentPage * PAGE_LINES + index} className="hover-row min-h-5">
      {line && onReference ? <TopicAddToChat onAdd={() => onReference(line)} /> : null}
      <pre className="whitespace-pre-wrap break-words text-xs">{line}</pre>
    </div>)}
  </div>
}

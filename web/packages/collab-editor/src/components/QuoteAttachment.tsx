import type { QuoteAttachmentProps } from "../types"
import { Chip } from "./Chip"

function getFileName(filePath: string) {
  return filePath.split("/").pop() || filePath
}

function truncateText(text: string, maxLen: number) {
  const normalized = text.replace(/\s+/g, " ").trim()
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen - 1)}…`
}

export function QuoteAttachment({ quotes, onRemove }: QuoteAttachmentProps) {
  if (quotes.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {quotes.map((quote, index) => (
        <Chip
          key={`${quote.filePath}-${index}`}
          color="cyan"
          label={getFileName(quote.filePath)}
          detail={truncateText(quote.text, 12)}
          tooltip={`${quote.filePath}\n\n${quote.text}`}
          onRemove={() => onRemove(index)}
        />
      ))}
    </div>
  )
}

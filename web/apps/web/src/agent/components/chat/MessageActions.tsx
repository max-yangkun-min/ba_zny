import { Check, Copy } from "lucide-react"
import { useState } from "react"
import { cn, copyToClipboard } from "../../lib/utils"

interface Props {
  content: string
  className?: string
}

export function MessageActions({ content, className }: Props) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    const ok = await copyToClipboard(content)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <div className={cn("flex items-center gap-1 mt-1.5", className)}>
      <button
        type="button"
        onClick={handleCopy}
        className={cn(
          "flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors",
          copied
            ? "text-[hsl(var(--primary))]"
            : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]",
        )}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span>{copied ? "已复制" : "复制"}</span>
      </button>
    </div>
  )
}

import { RefreshCcw } from "lucide-react"
import type { ParsedWhatIfPrompt } from "../lib/whatif-prompt"
import { MarkdownContent } from "../chat/markdown/MarkdownContent"

export interface WhatIfUserBubbleProps {
  parsed: ParsedWhatIfPrompt
  onQuoteClick?: (stepNumber: number) => void
}

/** SDK 与内置 Web 共用的 canonical 引用消息渲染。 */
export function WhatIfUserBubble({ parsed, onQuoteClick }: WhatIfUserBubbleProps) {
  const { fromStep, quotes, userText } = parsed
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.5)] px-2.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        <RefreshCcw size={10} />
        <span>{fromStep != null ? `重跑自 step ${fromStep}` : "重跑"}</span>
      </div>
      {quotes.length > 0 && (
        <div className="flex max-w-[min(72vw,42rem)] flex-col items-stretch gap-2">
          {quotes.map((quote, index) => {
            const clickable = quote.stepNumber != null && !!onQuoteClick
            const label = quote.stepNumber != null ? `步骤${quote.stepNumber} · ${quote.label}` : quote.label
            return (
              <div key={`${quote.stepNumber ?? "x"}-${index}`} className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.8)] px-3 py-2 text-left">
                <button type="button" disabled={!clickable} onClick={() => clickable && onQuoteClick(quote.stepNumber!)} className="inline-flex max-w-full items-center gap-1 text-[11px] font-medium text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] disabled:cursor-default" title={clickable ? "跳转到对应步骤卡片" : undefined}>
                  <span>↳</span><span className="truncate">{label}</span>
                </button>
                {quote.snapshot ? <div className="mt-1 border-l-2 border-[hsl(var(--accent-foreground)/0.35)] pl-2 text-xs leading-relaxed text-[hsl(var(--foreground)/0.8)]"><MarkdownContent className="blade-chat-prose">{quote.snapshot}</MarkdownContent></div> : null}
              </div>
            )
          })}
        </div>
      )}
      {userText && <div className="rounded-2xl border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-sm leading-relaxed text-[hsl(var(--user-msg-fg))]"><MarkdownContent className="blade-chat-prose">{userText}</MarkdownContent></div>}
    </div>
  )
}

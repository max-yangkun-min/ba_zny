import { RefreshCcw } from "lucide-react"
import { MarkdownContent } from "../markdown/MarkdownContent"
import type { ParsedWhatIfPrompt } from "../../lib/whatif-prompt"
import { useWhatIfQuoteContext } from "./whatif-quote-context"

interface Props {
  parsed: ParsedWhatIfPrompt
  /** 点击引用 chip 时回调。如果未传，尝试从 WhatIfQuoteProvider 取；两者都无则 chip 不可点。 */
  onQuoteClick?: (stepNumber: number) => void
}

/**
 * what-if 重跑 prompt 的紧凑展示：小徽章 + 步骤跳转 chip + 用户真正输入气泡。
 * 原 prompt 里夹带的 snapshot markdown 不再全量展开——它们对 LLM 有用，
 * 但对用户只会造成噪音；点 chip 可以跳到对应 step 卡查看。
 */
export function WhatIfUserBubble({ parsed, onQuoteClick }: Props) {
  const { onJumpToStep } = useWhatIfQuoteContext()
  const handleQuoteClick = onQuoteClick ?? onJumpToStep
  const { fromStep, quotes, userText } = parsed

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.5)] px-2.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        <RefreshCcw size={10} />
        <span>{fromStep != null ? `重跑自 step ${fromStep}` : "重跑"}</span>
      </div>

      {quotes.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {quotes.map((q, i) => {
            const clickable = q.stepNumber != null && !!handleQuoteClick
            const label =
              q.stepNumber != null ? `步骤${q.stepNumber} · ${q.label}` : q.label
            return (
              <button
                key={`${q.stepNumber ?? "x"}-${i}`}
                type="button"
                disabled={!clickable}
                onClick={() => clickable && handleQuoteClick!(q.stepNumber!)}
                className="inline-flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring)/0.5)] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-default disabled:hover:border-[hsl(var(--border))] disabled:hover:bg-[hsl(var(--card))]"
                title={clickable ? "跳转到对应步骤卡片" : undefined}
              >
                <span>↳</span>
                <span className="max-w-[14rem] truncate">{label}</span>
              </button>
            )
          })}
        </div>
      )}

      {userText && (
        <div className="rounded-2xl border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-sm leading-relaxed text-[hsl(var(--user-msg-fg))] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          <MarkdownContent
            className="prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_p]:mb-3 [&_p:last-child]:mb-0"
            controls={{ code: true }}
          >
            {userText}
          </MarkdownContent>
        </div>
      )}
    </div>
  )
}

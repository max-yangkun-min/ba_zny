import { useContextStats } from "../../hooks/use-context-stats"
import { useTokenPressure } from "../../hooks/use-token-pressure"
import { cn } from "../../lib/utils"

const TOKEN_FORMATTER = new Intl.NumberFormat("zh-CN")

function formatPercent(ratio: number) {
  return `${Math.round(ratio * 100)}%`
}

function formatTokens(value: number) {
  return TOKEN_FORMATTER.format(Math.max(0, Math.round(value)))
}

export function ContextPressureBar({ sessionId }: { sessionId: string }) {
  const { data } = useContextStats(sessionId)
  const pressure = useTokenPressure(sessionId)
  const progressWidth = `${Math.min(100, Math.max(0, pressure.ratio * 100))}%`

  return (
    <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--card))]/70 px-5 py-3">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        <div className="flex items-center justify-between gap-3 text-[11px]">
          <div className="flex items-center gap-2">
            <span className="font-medium text-[hsl(var(--foreground))]">上下文占用</span>
            <span
              className={cn(
                "rounded-full px-2 py-0.5 font-medium",
                pressure.level === "critical"
                  ? "bg-rose-500/10 text-rose-300"
                  : pressure.level === "warn"
                    ? "bg-amber-500/10 text-amber-300"
                    : "bg-slate-500/10 text-slate-300",
              )}
            >
              {pressure.level === "critical"
                ? "需要整理"
                : pressure.level === "warn"
                  ? "接近阈值"
                  : "正常"}
            </span>
          </div>
          <div className="font-mono text-[hsl(var(--muted-foreground))]">
            {formatTokens(data.tokens_used)} / {formatTokens(data.context_window)} token
            {data.compaction_ratio > 0 ? ` · 阈值 ${Math.round(data.compaction_ratio * 100)}%` : " · 已禁用"}
          </div>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-slate-500/10">
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-300",
              pressure.level === "critical"
                ? "bg-rose-400"
                : pressure.level === "warn"
                  ? "bg-amber-400"
                  : "bg-slate-400",
            )}
            style={{ width: progressWidth }}
          />
        </div>
        <div className="flex items-center justify-between text-[10px] text-[hsl(var(--muted-foreground))]">
          <span>{formatPercent(pressure.ratio)}</span>
          <span>整理后端配置生效时会按阈值自动整理</span>
        </div>
      </div>
    </div>
  )
}

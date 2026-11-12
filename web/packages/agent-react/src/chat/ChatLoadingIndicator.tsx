import { Sparkles } from "lucide-react"
import { useEffect, useState } from "react"
import { Shimmer } from "./ai-elements/shimmer"

export function isPreparingReply(messages: readonly { role: string; kind?: string }[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.kind === "context") continue
    if (message.role === "assistant") return false
    if (message.role === "user") return true
  }
  return true
}

const MAX_LIVE_CLOCK_MS = 180_000

export function formatLoadingElapsed(elapsedMs: number): string {
  const safeMs = Math.max(0, elapsedMs)
  if (safeMs < 10_000) {
    return `${(Math.round(safeMs / 100) / 10).toFixed(1)}s`
  }
  const totalSec = Math.floor(safeMs / 1000)
  if (totalSec < 60) {
    return `${totalSec}s`
  }
  const min = Math.floor(totalSec / 60)
  const sec = String(totalSec % 60).padStart(2, "0")
  return `${min}m${sec}s`
}

export function resolveLoadingStageLabel({
  preparing,
  elapsedMs,
  activeToolLabel,
}: {
  preparing: boolean
  elapsedMs: number
  activeToolLabel?: string | null
}): string {
  if (activeToolLabel) return activeToolLabel
  if (!preparing) return "正在生成中…"
  if (elapsedMs < 1_200) return "消息已送达，正在准备环境…"
  return "正在准备可用工具…"
}

export function ChatLoadingIndicator({
  preparing = false,
  startedAtMs,
  activeToolLabel,
}: {
  preparing?: boolean
  startedAtMs?: number | null
  activeToolLabel?: string | null
}) {
  const [mountTime] = useState(() => Date.now())
  const originMs =
    typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0
      ? startedAtMs
      : mountTime
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const elapsed = Math.max(0, nowMs - originMs)
    if (elapsed >= MAX_LIVE_CLOCK_MS) return
    const delayMs = elapsed < 10_000 ? 100 : 1_000
    const timer = window.setTimeout(() => {
      setNowMs(Date.now())
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [originMs, nowMs])

  const elapsedMs = Math.max(0, nowMs - originMs)
  const label = resolveLoadingStageLabel({ preparing, elapsedMs, activeToolLabel })

  return (
    <output
      data-testid="chat-loading-indicator"
      className="flex min-h-[38px] items-center gap-2.5 px-1.5 py-1 text-xs text-[hsl(var(--muted-foreground))]"
      aria-live="polite"
    >
      <span
        className="blade-loading-pulse flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))]"
        aria-hidden="true"
      >
        <Sparkles size={12} />
      </span>
      <Shimmer as="span" className="min-w-0 truncate text-[13px] font-medium leading-5">
        {label}
      </Shimmer>
      <span
        data-testid="chat-loading-elapsed"
        className="shrink-0 rounded-md border border-[hsl(var(--border)/0.7)] bg-[hsl(var(--muted)/0.45)] px-1.5 py-0.5 font-mono text-xs tabular-nums text-[hsl(var(--muted-foreground))]"
      >
        {formatLoadingElapsed(elapsedMs)}
      </span>
    </output>
  )
}

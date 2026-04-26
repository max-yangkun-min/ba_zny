import { ChevronDown, ChevronRight, Loader2, Square, XCircle } from "lucide-react"
import { useState } from "react"
import { getSocket } from "../../api/socket"
import type { CompactionInfo } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { cn } from "../../lib/utils"

const PERCENT_FORMATTER = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 0,
})
function formatTokens(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "0"
  }
  const k = value / 1000
  if (k < 1) {
    return `${Math.round(value)}`
  }
  return k < 10 ? `${k.toFixed(1)}k` : `${Math.round(k)}k`
}

function formatSavedRatio(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "0%"
  }
  return PERCENT_FORMATTER.format(Math.max(0, Math.min(1, value)))
}

function shortId(compactionId: string | undefined) {
  if (!compactionId) {
    return "------"
  }
  return compactionId.slice(0, 6)
}

function getToneClass(compaction: CompactionCardState) {
  if (compaction.status === "failed") {
    return "border-rose-500/25 bg-rose-500/8 text-rose-100"
  }
  if (compaction.status === "interrupted") {
    return "border-amber-500/25 bg-amber-500/8 text-amber-100"
  }
  if (compaction.status === "streaming") {
    return "border-sky-500/25 bg-sky-500/8 text-sky-100"
  }
  return "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
}

type CompactionCardState = CompactionInfo & {
  status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
}

export function CompactionCard({
  sessionId,
  compaction,
  status,
}: {
  sessionId: string
  compaction?: CompactionInfo | null
  status?: "streaming" | "completed" | "paused" | "failed" | "interrupted"
}) {
  const activeCompaction = useChatStore((state) => state.activeCompactions[sessionId] ?? null)
  const source = compaction
    ? ({
        ...compaction,
        status: status ?? "completed",
      } satisfies CompactionCardState)
    : activeCompaction
  const [expanded, setExpanded] = useState(false)

  if (!source || !source.compaction_id) {
    return null
  }

  const canCancel = source.status === "streaming"
  const archivedCount = source.archived_count ?? 0
  const canExpand =
    source.status === "completed" && typeof source.summary_full === "string" && source.summary_full.trim().length > 0

  return (
    <div
      className={cn(
        "rounded-2xl border px-4 py-3 shadow-sm transition-colors",
        getToneClass(source),
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.12em] text-[hsl(var(--muted-foreground))]">
            {source.status === "streaming" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : source.status === "failed" ? (
              <XCircle size={13} />
            ) : source.status === "interrupted" ? (
              <Square size={12} />
            ) : null}
            <span>对话整理</span>
            <span className="font-mono">#{shortId(source.compaction_id)}</span>
          </div>

          {source.status === "streaming" ? (
            <div className="space-y-1">
              <div className="text-sm font-medium">正在整理对话历史…</div>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">
                当前上下文约 {formatTokens(source.tokens_before)} token
              </div>
            </div>
          ) : source.status === "interrupted" ? (
            <div className="space-y-1">
              <div className="text-sm font-medium">整理已取消</div>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">
                未写入整理结果，原始对话保持不变
              </div>
            </div>
          ) : source.status === "failed" ? (
            <div className="space-y-1">
              <div className="text-sm font-medium">
                整理失败：{source.failure_reason || "未知原因"}
              </div>
              {source.fallback_applied ? (
                <div className="text-xs text-[hsl(var(--muted-foreground))]">已使用备用方案</div>
              ) : null}
            </div>
          ) : (
            <div className="space-y-1">
              <div className="text-sm font-medium">
                对话已整理，省下 {formatSavedRatio(source.saved_ratio)}（
                {formatTokens(source.tokens_before)} → {formatTokens(source.tokens_after)} token），
                归档 {archivedCount} 个文件
              </div>
              {canExpand ? (
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => !prev)}
                  className="group flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
                  aria-expanded={expanded}
                >
                  {expanded ? (
                    <ChevronDown size={13} className="shrink-0" />
                  ) : (
                    <ChevronRight size={13} className="shrink-0" />
                  )}
                  <span className={cn("text-left", !expanded && "line-clamp-2")}>
                    {expanded ? "收起完整摘要" : source.summary_preview || "展开完整摘要"}
                  </span>
                </button>
              ) : source.summary_preview ? (
                <div className="line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                  {source.summary_preview}
                </div>
              ) : null}
              {canExpand && expanded ? (
                <pre className="mt-2 max-h-[480px] overflow-auto whitespace-pre-wrap rounded-lg border border-current/10 bg-black/10 px-3 py-2 font-mono text-[11px] leading-relaxed text-[hsl(var(--foreground))]">
                  {source.summary_full}
                </pre>
              ) : null}
            </div>
          )}
        </div>

        {canCancel ? (
          <button
            type="button"
            onClick={() => getSocket().stop(sessionId)}
            className="shrink-0 rounded-lg border border-current/20 px-2.5 py-1 text-[11px] font-medium transition-opacity hover:opacity-80"
          >
            取消整理
          </button>
        ) : null}
      </div>
    </div>
  )
}

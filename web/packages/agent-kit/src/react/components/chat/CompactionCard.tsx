import { ChevronDown, ChevronRight, Loader2, Square, XCircle } from "lucide-react"
import { useState } from "react"
import { getSocket } from "../../api/socket"
import type { ArchivedFileInfo, ArchivedToolCallInfo, CompactionInfo } from "../../schemas/message"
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

type CompactionCardState = CompactionInfo & {
  status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
}

const ARCHIVED_TOOL_LABELS: Record<string, string> = {
  GetSkillContent: "读取技能内容",
  SearchSkills: "搜索技能",
  ListSkillTools: "列出技能工具",
  LoadSkillTools: "加载技能工具",
}

function getArchivedToolLabel(item: ArchivedToolCallInfo) {
  const name = item.tool_name?.trim()
  if (!name) {
    return "工具调用"
  }
  return ARCHIVED_TOOL_LABELS[name] ?? name
}

function getArchivePath(item: ArchivedToolCallInfo, files: ArchivedFileInfo[]) {
  if (item.archive_path) {
    return item.archive_path
  }
  return files.find((file) => file.tool_name === item.tool_name)?.relative_path ?? null
}

function isGenericArchiveSummary(summary: string | null | undefined) {
  return /^已归档\s*\d+\s*个大型工具结果。?$/.test(summary?.trim() ?? "")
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
  const archivedFiles = source.archived_files ?? []
  const archivedToolCalls = source.archived_tool_calls ?? []
  const archivedCount = source.archived_count ?? archivedToolCalls.length ?? archivedFiles.length
  const hasSummary =
    typeof source.summary_full === "string" &&
    source.summary_full.trim().length > 0 &&
    !isGenericArchiveSummary(source.summary_full)
  const hasFailureReason = source.status === "failed" && Boolean(source.failure_reason)
  const canExpand =
    (source.status === "completed" && (hasSummary || archivedToolCalls.length > 0)) ||
    hasFailureReason

  return (
    <div className="text-xs text-[hsl(var(--muted-foreground))]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => canExpand && setExpanded((prev) => !prev)}
          className={cn(
            "inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))]/65 transition-colors hover:bg-[hsl(var(--muted))]/60 hover:text-[hsl(var(--foreground))]",
            !canExpand && "cursor-default hover:bg-transparent hover:text-[hsl(var(--muted-foreground))]/65",
          )}
          aria-expanded={expanded}
        >
          {canExpand ? (
            expanded ? (
              <ChevronDown size={12} className="shrink-0" />
            ) : (
              <ChevronRight size={12} className="shrink-0" />
            )
          ) : null}
          <span>
            {source.status === "streaming" ? (
              <span className="inline-flex items-center gap-1">
                <Loader2 size={12} className="animate-spin" />
                正在压缩上下文
              </span>
            ) : source.status === "failed" ? (
              <span className="inline-flex items-center gap-1 text-rose-500/80">
                <XCircle size={12} />
                上下文压缩失败
              </span>
            ) : source.status === "interrupted" ? (
              <span className="inline-flex items-center gap-1 text-amber-500/80">
                <Square size={11} />
                上下文压缩已取消
              </span>
            ) : (
              "上下文已压缩"
            )}
          </span>
        </button>

        {canCancel ? (
          <button
            type="button"
            onClick={() => void getSocket().stop(sessionId)}
            className="shrink-0 rounded-md border border-current/15 px-2 py-0.5 text-[11px] transition-opacity hover:opacity-80"
          >
            取消整理
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="mt-1 max-w-3xl rounded-lg border border-[hsl(var(--border))]/70 bg-[hsl(var(--card))]/80 px-3 py-2 text-[11px] leading-relaxed shadow-sm">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[hsl(var(--muted-foreground))]">
            <span>#{shortId(source.compaction_id)}</span>
            <span>
              节省 {formatSavedRatio(source.saved_ratio)}（{formatTokens(source.tokens_before)} →{" "}
              {formatTokens(source.tokens_after)} token）
            </span>
            <span>归档 {archivedCount} 个工具结果</span>
          </div>

          {archivedToolCalls.length > 0 ? (
            <div className="mt-2 space-y-1.5">
              {archivedToolCalls.map((item, index) => {
                const archivePath = getArchivePath(item, archivedFiles)
                return (
                  <div
                    key={item.tool_call_id || item.entry_id || `${item.tool_name}-${index}`}
                    className="rounded-md border border-[hsl(var(--border))]/70 bg-[hsl(var(--muted))]/35 px-2 py-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[hsl(var(--foreground))]">
                      <span className="font-medium">{getArchivedToolLabel(item)}</span>
                      {item.tool_call_id ? (
                        <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                          {item.tool_call_id}
                        </span>
                      ) : null}
                    </div>
                    {archivePath ? (
                      <div className="mt-0.5 break-all font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                        {archivePath}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}

          {hasSummary ? (
            <pre className="mt-2 max-h-[360px] overflow-auto whitespace-pre-wrap rounded-md border border-[hsl(var(--border))]/70 bg-[hsl(var(--muted))]/25 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-[hsl(var(--foreground))]">
              {source.summary_full}
            </pre>
          ) : null}

          {source.status === "failed" && source.failure_reason ? (
            <div className="mt-2 text-rose-500/90">失败原因：{source.failure_reason}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

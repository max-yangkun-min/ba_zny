/**
 * 输入框底部的全会话统计（开发者视图专用）。
 *
 * 概要用次要色紧凑展示，点开看主/子拆分、样本数与覆盖情况。文案只用业务语言。
 */

import { useState } from "react"
import type {
  SessionStats,
  SessionStatsGroup,
  SessionStatsMetric,
} from "@/lib/session-stats-api"

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60_000).toFixed(1)}min`
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`
}

function metricText(
  metric: SessionStatsMetric,
  format: (value: number) => string,
  unit: string,
): string {
  if (metric.value === null) return "—"
  return `${format(metric.value)}${unit}`
}

function hasDurationSamples(group: SessionStatsGroup): boolean {
  return (
    group.model_requests.sample_count > 0 ||
    group.tool_duration_ms.sample_count > 0 ||
    group.compaction_duration_ms.sample_count > 0
  )
}

function MetricRow({
  label,
  metric,
  format,
  unit,
  cumulative = false,
}: {
  label: string
  metric: SessionStatsMetric
  format: (value: number) => string
  unit: string
  cumulative?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span>{label}</span>
      <span className="tabular-nums">
        {metricText(
          cumulative ? { ...metric, value: metric.sample_count > 0 ? metric.total ?? null : null } : metric,
          format,
          unit,
        )}
        <span className="ml-1 opacity-70">（{metric.sample_count} 个样本）</span>
      </span>
    </div>
  )
}

function GroupDetails({ title, group }: { title: string; group: SessionStatsGroup }) {
  return (
    <div className="space-y-0.5">
      <p className="font-medium">{title}</p>
      <MetricRow label="模型请求" metric={group.model_requests} format={(v) => String(v)} unit=" 次" />
      <p className="pl-3 opacity-80">
        成功 {group.model_requests.success} · 失败 {group.model_requests.error} · 取消{" "}
        {group.model_requests.cancelled} · 进行中 {group.model_requests.running}
      </p>
      <MetricRow label="模型耗时（累加）" metric={group.model_duration_ms} format={formatDuration} unit="" cumulative />
      <MetricRow label="首 token 平均" metric={group.ttft_ms} format={formatDuration} unit="" />
      <MetricRow
        label="首 token 全链路"
        metric={group.first_token_delivery_ms}
        format={formatDuration}
        unit=""
      />
      <MetricRow
        label="解码速度"
        metric={group.decode_tokens_per_second}
        format={(v) => v.toFixed(0)}
        unit=" tok/s"
      />
      <MetricRow label="工具耗时（累加）" metric={group.tool_duration_ms} format={formatDuration} unit="" cumulative />
      <MetricRow
        label="上下文压缩耗时"
        cumulative
        metric={group.compaction_duration_ms}
        format={formatDuration}
        unit=""
      />
      <MetricRow label="平均每轮耗时" metric={group.chat_turn_duration_ms} format={formatDuration} unit="" />
      <MetricRow
        label="子智能体平均运行"
        metric={group.subagent_run_duration_ms}
        format={formatDuration}
        unit=""
      />
      <p className="pl-3 opacity-80">子运行 {group.subagent_run_count} 段</p>
      <p className="pl-3 opacity-80">
        token：提示词 {formatTokens(group.prompt_tokens.total ?? 0)} · 输出{" "}
        {formatTokens(group.completion_tokens.total ?? 0)}
        {group.total_tokens.complete
          ? ` · 合计 ${formatTokens(group.total_tokens.total ?? 0)}`
          : ` · 合计 ${formatTokens(group.total_tokens.partial_total)}（已记录，覆盖不完整）`}
        （{group.total_tokens.sample_count} 条用量样本）
      </p>
      <p className="pl-3 opacity-80">
        缓存命中{" "}
        {group.cache_hit_ratio.value === null
          ? "—"
          : formatPercent(group.cache_hit_ratio.value)}
        （{group.cache_hit_ratio.sample_count} 条缓存样本）
      </p>
    </div>
  )
}

export function SessionStatsBadge({
  stats,
  loading,
  stale,
  unavailable,
}: {
  stats: SessionStats | undefined
  loading: boolean
  stale: boolean
  unavailable: boolean
}) {
  const [expanded, setExpanded] = useState(false)

  if (unavailable) {
    return (
      <p className="text-[11px] text-[hsl(var(--muted-foreground))]">统计暂不可用</p>
    )
  }
  if (!stats) {
    return (
      <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
        {loading ? "正在统计本次会话…" : "统计暂不可用"}
      </p>
    )
  }

  const { total } = stats
  const requests = total.model_requests
  const hasDurations = hasDurationSamples(total)
  const hasUsage = total.total_tokens.sample_count > 0
  return (
    <div className="text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        {hasDurations ? (
          <>
            <span>{requests.sample_count} 次模型请求</span>
            <span aria-hidden="true">·</span>
            <span>
              首 token 平均{" "}
              {total.ttft_ms.value === null ? "—" : formatDuration(total.ttft_ms.value)}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {total.decode_tokens_per_second.value === null
                ? "解码速度 —"
                : `${total.decode_tokens_per_second.value.toFixed(0)} tok/s`}
            </span>
          </>
        ) : (
          <span>暂无可统计的耗时</span>
        )}
        {hasUsage ? (
          <>
            <span aria-hidden="true">·</span>
            <span>
              已记录 {formatTokens(total.total_tokens.partial_total)} tokens
              {total.cache_hit_ratio.value === null
                ? ""
                : ` · 缓存 ${formatPercent(total.cache_hit_ratio.value)}`}
            </span>
          </>
        ) : null}
        {stale ? <span className="opacity-70">（上次结果，正在刷新）</span> : null}
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          className="rounded border border-[hsl(var(--border))] px-1.5"
        >
          {expanded ? "收起" : "详情"}
        </button>
      </div>
      {expanded ? (
        <div className="mt-1 space-y-1 border-t border-[hsl(var(--border))] pt-1">
          <p>耗时为累加口径，并行和嵌套可能重复覆盖同一墙钟时间。</p>
          <GroupDetails title="主对话" group={stats.main} />
          <GroupDetails title="子智能体" group={stats.subagents} />
          <GroupDetails title="合计" group={stats.total} />
        </div>
      ) : null}
    </div>
  )
}

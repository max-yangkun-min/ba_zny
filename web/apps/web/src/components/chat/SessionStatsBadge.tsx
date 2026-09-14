/**
 * 输入框底部的全会话统计（开发者视图专用）。
 *
 * 概要用次要色紧凑展示，点「详情」在弹窗里看主/子拆分、样本数与覆盖情况。
 * 弹窗固定高度、正文自己滚动——详情条目多且长，撑开会把输入框顶出视口。
 * 文案只用业务语言。
 */

import { XIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { readLiveTokensPerSecond } from "@/lib/token-speed"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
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
  sessionId,
  isStreaming,
  stats,
  loading,
  stale,
  unavailable,
}: {
  sessionId: string
  isStreaming: boolean
  stats: SessionStats | undefined
  loading: boolean
  stale: boolean
  unavailable: boolean
}) {
  const [open, setOpen] = useState(false)
  // 流式期间每秒采一次窗口速度：窗口本身按 delta 写入（在 event-bridge 里），
  // 这里只负责按节奏重渲染。空闲不跑定时器。
  //
  // 注意 tick 只用来**触发重渲**，取值时必须现读 `Date.now()`：这个组件在两次
  // tick 之间还会因为消息/打字机更新而重渲，而那时窗口里已经有比 `clock` 更新的
  // 事件。拿旧时间戳去读，那些事件就成了"未来"的，跨度会被算成负数或不断缩小，
  // 速度于是瞬间虚高/消失/掉回历史均值，直到下一次 tick 才对。
  // 这个 state 只用来触发重渲（值本身不用）：窗口速度会随时间衰减，没有新
  // delta 时也得定期把显示拉回真实值。用 `void` 显式表明"读到它就是为了建
  // 依赖"，而不是漏了使用。
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!isStreaming) return
    const timer = window.setInterval(() => setTick((value) => value + 1), 1_000)
    return () => window.clearInterval(timer)
  }, [isStreaming])
  void tick
  const liveTps = isStreaming ? readLiveTokensPerSecond(sessionId, Date.now()) : null

  // 历史统计取不到 ≠ 实时速度取不到：后者是在前端按 delta 自己算的，跟 /stats
  // 没关系。`/stats` 那一条请求失败（或这轮还没结算）时不能把实时值一起藏掉，
  // 那正好是它最有用的时候。只有连实时值都没有时才显示"暂不可用"。
  if (unavailable) {
    if (liveTps === null) {
      return (
        <p className="text-[11px] text-[hsl(var(--muted-foreground))]">统计暂不可用</p>
      )
    }
    return (
      <div className="text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
        <span>实时 {liveTps.toFixed(0)} tok/s</span>
      </div>
    )
  }
  // 首轮还没结算过时 stats 是空对象/undefined，但实时速度此刻已经能算了 —
  // 不能因为历史统计没数据就把这个数字也藏起来，那正好是它最有用的时候。
  if (!stats) {
    if (liveTps === null) {
      return (
        <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
          {loading ? "正在统计本次会话…" : "统计暂不可用"}
        </p>
      )
    }
    return (
      <div className="text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
        <span>实时 {liveTps.toFixed(0)} tok/s</span>
      </div>
    )
  }

  const { total } = stats
  const requests = total.model_requests
  const hasDurations = hasDurationSamples(total)
  const hasUsage = total.total_tokens.sample_count > 0
  // 流式期间显示当前窗口速度，空闲回落到历史平均：两者口径不同（实时是
  // 最近 1s，历史是全会话 Σtokens/Σdecode_ms），混在一起会让人看不懂
  // 为什么数字会跳。用同一个位置、同一串文案，只在流式时换成实时值。
  const decodeTps = liveTps ?? total.decode_tokens_per_second.value
  return (
    <div className="text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        {hasDurations || liveTps !== null ? (
          <>
            {requests.sample_count > 0 ? (
              <>
                <span>{requests.sample_count} 次模型请求</span>
                <span aria-hidden="true">·</span>
              </>
            ) : null}
            {total.ttft_ms.value !== null ? (
              <>
                <span>首 token 平均 {formatDuration(total.ttft_ms.value)}</span>
                <span aria-hidden="true">·</span>
              </>
            ) : null}
            <span>
              {liveTps !== null ? "实时 " : ""}
              {decodeTps === null ? "解码速度 —" : `${decodeTps.toFixed(0)} tok/s`}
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
          onClick={() => setOpen(true)}
          className="rounded border border-[hsl(var(--border))] px-1.5"
          aria-haspopup="dialog"
        >
          详情
        </button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="m-0 flex max-h-[min(560px,calc(100vh-64px))] w-[min(760px,calc(100vw-48px))] flex-col gap-0 overflow-hidden p-0 text-left"
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-2">
            <DialogTitle className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
              会话统计详情
            </DialogTitle>
            <DialogClose
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
              aria-label="关闭会话统计详情"
            >
              <XIcon size={14} aria-hidden="true" />
            </DialogClose>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-auto px-4 py-3 text-[13px] leading-6 text-[hsl(var(--muted-foreground))]">
            <DialogDescription className="text-[hsl(var(--muted-foreground))]">
              耗时为累加口径，并行和嵌套可能重复覆盖同一墙钟时间。
            </DialogDescription>
            <GroupDetails title="主对话" group={stats.main} />
            <GroupDetails title="子智能体" group={stats.subagents} />
            <GroupDetails title="合计" group={stats.total} />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

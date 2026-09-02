import { apiFetch } from "@/agent/api/client"
import { useQuery } from "@tanstack/react-query"
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Loader2,
  RefreshCw,
  Users,
} from "lucide-react"
import { useState } from "react"

type OverviewRange = "today" | "7d" | "30d"

type OverviewData = {
  range: OverviewRange
  period: { from: string; to: string }
  sessions_total: number | null
  sessions_created: number | null
  sessions_created_today: number | null
  sessions_active: number | null
  sessions_completed: number | null
  sessions_failed: number | null
  sessions_interrupted: number | null
  llm_calls: number | null
  llm_errors: number | null
  llm_error_rate: number | null
  active_users: number | null
}

export type AdminOverviewResponse = {
  generated_at: string
  tz: string
  data_delay_s: number
  cache: { hit: boolean; age_s: number }
  degraded: boolean
  unavailable: string[]
  data: OverviewData
  definitions: Record<string, string>
}

const RANGE_OPTIONS: Array<{ value: OverviewRange; label: string }> = [
  { value: "today", label: "今日" },
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" },
]

const FIELD_LABELS: Record<string, string> = {
  sessions_total: "会话总量",
  sessions_created: "新增会话",
  sessions_created_today: "今日新增会话",
  sessions_active: "当前活跃会话",
  sessions_completed: "完成会话",
  sessions_failed: "失败会话",
  sessions_interrupted: "中断会话",
  llm_calls: "LLM 调用",
  llm_errors: "LLM 错误",
  llm_error_rate: "LLM 错误率",
  active_users: "活跃用户",
}

const DISPLAY_DEFINITIONS: Record<string, string> = {
  sessions_total: "平台中已经记录的会话总数",
  sessions_active: "当前仍在处理中的会话数",
  sessions_created: "所选时段内新建的会话数",
  active_users: "所选时段内使用过 LLM 的去重用户数",
  llm_error_rate: "所选时段内 LLM 调用出错的比例；没有调用时不显示比例",
}

const NUMBER_FORMATTER = new Intl.NumberFormat("zh-CN")
const TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZone: "Asia/Shanghai",
})

export function fetchAdminOverview(range: OverviewRange): Promise<AdminOverviewResponse> {
  return apiFetch<AdminOverviewResponse>(`/api/admin/dashboard/summary?range=${range}`)
}

export function AdminOverviewPage() {
  const [range, setRange] = useState<OverviewRange>("7d")
  const query = useQuery({
    queryKey: ["admin-dashboard-summary", range],
    queryFn: () => fetchAdminOverview(range),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  })

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6 lg:p-8">
      <div className="flex flex-col gap-4 border-b border-[hsl(var(--border))] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">系统总览</h2>
          <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
            快速了解平台当前状态和所选时间范围内的使用情况。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg bg-[hsl(var(--muted))] p-1">
            {RANGE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setRange(option.value)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  range === option.value
                    ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                    : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
            className="inline-flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs font-medium transition hover:bg-[hsl(var(--accent))] disabled:opacity-60"
          >
            {query.isFetching ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <RefreshCw className="size-4" />
            )}
            刷新
          </button>
        </div>
      </div>

      {query.isPending && !query.data ? (
        <OverviewLoading />
      ) : !query.data ? (
        <OverviewError onRetry={() => void query.refetch()} />
      ) : (
        <OverviewContent response={query.data} refreshError={query.isError} />
      )}
    </div>
  )
}

export function OverviewContent({
  response,
  refreshError = false,
}: {
  response: AdminOverviewResponse
  refreshError?: boolean
}) {
  const { data } = response
  const isEmpty = [
    data.sessions_created,
    data.sessions_completed,
    data.sessions_failed,
    data.sessions_interrupted,
    data.llm_calls,
  ].every((value) => value === 0)
  const unavailableLabels = response.unavailable.map((field) => FIELD_LABELS[field] ?? field)
  const anomalyTotal = sumAvailable([
    data.sessions_failed,
    data.sessions_interrupted,
    data.llm_errors,
  ])
  const anomalyUnknown = [
    data.sessions_failed,
    data.sessions_interrupted,
    data.llm_errors,
  ].some((value) => value == null)

  return (
    <>
      <section aria-labelledby="overview-metrics-title">
        <div className="mb-3 flex items-center justify-between gap-4">
          <h3 id="overview-metrics-title" className="text-sm font-semibold">
            关键指标
          </h3>
          <div className="text-right text-xs text-[hsl(var(--muted-foreground))]">
            {refreshError ? (
              <p className="text-[hsl(var(--swf-warning))]">刷新失败，仍显示上次成功数据</p>
            ) : null}
            <p>数据截至 {formatTime(response.generated_at)} · 每 60 秒自动刷新</p>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard
            label="会话总量"
            value={formatNumber(data.sessions_total)}
            definition={DISPLAY_DEFINITIONS.sessions_total}
            icon={Activity}
          />
          <MetricCard
            label="当前活跃会话"
            value={formatNumber(data.sessions_active)}
            definition={DISPLAY_DEFINITIONS.sessions_active}
            icon={Clock3}
          />
          <MetricCard
            label="新增会话"
            value={formatNumber(data.sessions_created)}
            definition={DISPLAY_DEFINITIONS.sessions_created}
            icon={Activity}
          />
          <MetricCard
            label="活跃用户"
            value={formatNumber(data.active_users)}
            definition={DISPLAY_DEFINITIONS.active_users}
            icon={Users}
          />
          <MetricCard label="完成会话" value={formatNumber(data.sessions_completed)} />
          <MetricCard label="LLM 调用" value={formatNumber(data.llm_calls)} />
          <MetricCard
            label="LLM 错误"
            value={formatNumber(data.llm_errors)}
            tone={data.llm_errors ? "warning" : "default"}
          />
          <MetricCard
            label="LLM 错误率"
            value={formatRate(data.llm_error_rate)}
            definition={DISPLAY_DEFINITIONS.llm_error_rate}
            tone={data.llm_errors ? "warning" : "default"}
          />
        </div>
      </section>

      {isEmpty && !response.degraded ? (
        <section className="rounded-xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] px-6 py-8 text-center">
          <CheckCircle2 className="mx-auto size-7 text-[hsl(var(--muted-foreground))]" />
          <h3 className="mt-3 text-sm font-medium">所选范围内暂无活动数据</h3>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            新的会话和 LLM 调用出现后，这里会自动更新。
          </p>
        </section>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
          <div className="flex items-start gap-3">
            {response.degraded ? (
              <AlertTriangle className="mt-0.5 size-5 shrink-0 text-[hsl(var(--swf-warning))]" />
            ) : (
              <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-[hsl(var(--swf-success))]" />
            )}
            <div className="min-w-0">
              <h3 className="font-medium">数据健康</h3>
              <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                {response.degraded
                  ? `部分指标暂不可用：${unavailableLabels.join("、") || "未知指标"}`
                  : "总览数据采集正常，所有指标均可用。"}
              </p>
              <p className="mt-3 text-xs text-[hsl(var(--muted-foreground))]">
                数据更新时间以页面顶部时间为准
                {response.data_delay_s > 0 ? ` · 延迟 ${response.data_delay_s} 秒` : ""}
              </p>
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
          <div className="flex items-start gap-3">
            {anomalyTotal === 0 && !anomalyUnknown ? (
              <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-[hsl(var(--swf-success))]" />
            ) : (
              <AlertTriangle className="mt-0.5 size-5 shrink-0 text-[hsl(var(--swf-warning))]" />
            )}
            <div className="min-w-0 flex-1">
              <h3 className="font-medium">异常摘要</h3>
              {anomalyUnknown ? (
                <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                  部分异常指标暂不可用，当前无法确认是否存在失败或中断记录。
                </p>
              ) : anomalyTotal === 0 ? (
                <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                  所选范围内没有失败、中断或 LLM 错误记录。
                </p>
              ) : (
                <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
                  <SummaryItem label="失败会话" value={data.sessions_failed} />
                  <SummaryItem label="中断会话" value={data.sessions_interrupted} />
                  <SummaryItem label="LLM 错误" value={data.llm_errors} />
                </dl>
              )}
            </div>
          </div>
        </section>
      </div>
    </>
  )
}

function MetricCard({
  label,
  value,
  definition,
  icon: Icon,
  tone = "default",
}: {
  label: string
  value: string
  definition?: string
  icon?: typeof Activity
  tone?: "default" | "warning"
}) {
  return (
    <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2 text-xs text-[hsl(var(--muted-foreground))]">
        <span title={definition}>{label}</span>
        {Icon ? <Icon className="size-4" /> : null}
      </div>
      <div
        className={`mt-3 font-mono text-2xl font-semibold tabular-nums ${
          tone === "warning" ? "text-[hsl(var(--swf-warning))]" : ""
        }`}
      >
        {value}
      </div>
    </div>
  )
}

function SummaryItem({ label, value }: { label: string; value: number | null }) {
  return (
    <div>
      <dt className="text-xs text-[hsl(var(--muted-foreground))]">{label}</dt>
      <dd className="mt-1 font-mono text-lg font-semibold tabular-nums">{formatNumber(value)}</dd>
    </div>
  )
}

function OverviewLoading() {
  return (
    <div aria-label="正在加载总览" className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 8 }, (_, index) => (
          <div
            key={index}
            className="h-28 animate-pulse rounded-xl bg-[hsl(var(--muted))]"
          />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="h-32 animate-pulse rounded-xl bg-[hsl(var(--muted))]" />
        <div className="h-32 animate-pulse rounded-xl bg-[hsl(var(--muted))]" />
      </div>
    </div>
  )
}

function OverviewError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex min-h-64 flex-col items-center justify-center rounded-xl border border-dashed border-[hsl(var(--border))] px-6 text-center">
      <AlertTriangle className="size-7 text-[hsl(var(--swf-warning))]" />
      <h3 className="mt-3 font-medium">总览数据加载失败</h3>
      <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
        请稍后重试，现有管理员配置不受影响。
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-4 inline-flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm hover:bg-[hsl(var(--accent))]"
      >
        <RefreshCw className="size-4" />
        重新加载
      </button>
    </div>
  )
}

function formatNumber(value: number | null): string {
  return value == null ? "—" : NUMBER_FORMATTER.format(value)
}

function formatRate(value: number | null): string {
  if (value == null) return "—"
  return new Intl.NumberFormat("zh-CN", {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(value)
}

function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "—" : TIME_FORMATTER.format(date)
}

function sumAvailable(values: Array<number | null>): number | null {
  const available = values.filter((value): value is number => value != null)
  return available.length === 0 ? null : available.reduce((sum, value) => sum + value, 0)
}

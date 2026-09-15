import { apiFetch } from "@/agent/api/client"
import { useQuery } from "@tanstack/react-query"
import { Loader2, RefreshCw } from "lucide-react"
import type { ReactNode } from "react"
import { useLocation, useSearch } from "wouter"
import {
  CallsChart,
  LatencyChart,
  OutcomeChart,
  UsersChart,
  formatLatency,
  latencyOverflow,
  type TrendPoint,
} from "./AdminTrendCharts"

type Range = "7d" | "30d" | "90d"
type Bucket = "day" | "week" | "month"
type Series = { metric: string; unit: string; points: TrendPoint[]; available_from?: string; error?: string; basis?: string }
export type AdminTrendsResponse = { generated_at: string; tz: string; data_fresh_at: string | null; degraded: boolean; data: { range: Range; bucket: Bucket; series: Series[] } }

const ranges: Array<[Range, string]> = [["7d", "近 7 天"], ["30d", "近 30 天"], ["90d", "近 90 天"]]
const buckets: Array<[Bucket, string]> = [["day", "日"], ["week", "周"], ["month", "月"]]
const titles: Record<string, string> = { active_users: "活跃用户", sessions_created: "新建会话", llm_calls: "模型调用量", llm_errors: "模型错误数", sessions_outcome: "会话结果分布", llm_latency: "模型响应时间" }

export function AdminTrendsPage() {
  const search = useSearch()
  const [, navigate] = useLocation()
  const params = new URLSearchParams(search)
  const range = (params.get("range") as Range) || "30d"
  const bucket = (params.get("bucket") as Bucket) || "day"
  const selectedRange = ranges.some(([value]) => value === range) ? range : "30d"
  const selectedBucket = buckets.some(([value]) => value === bucket) && !(selectedRange === "7d" && bucket !== "day") ? bucket : "day"
  const query = useQuery({
    queryKey: ["admin-dashboard-trends", selectedRange, selectedBucket],
    queryFn: () => apiFetch<AdminTrendsResponse>(`/api/admin/dashboard/trends?range=${selectedRange}&bucket=${selectedBucket}`),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })
  const setFilter = (key: "range" | "bucket", value: string) => {
    const next = new URLSearchParams(params)
    next.set("tab", "trends")
    next.set(key, value)
    if (key === "range" && value === "7d") next.set("bucket", "day")
    navigate(`/admin?${next.toString()}`)
  }
  const series = query.data?.data.series ?? []
  const byMetric = (metric: string) => series.find((item) => item.metric === metric)
  const chartPoints = (metric: string) => { const item = byMetric(metric); const cutoff = item?.available_from; return (item?.points ?? []).map((point) => cutoff && bucketEndsBefore(point.t, selectedBucket, cutoff) ? { ...point, v: null, p50: null, p95: null } : point) }
  const hasValues = (item?: Series) => item?.points.some((point) => [point.v, point.completed, point.failed, point.interrupted, point.p50, point.p95].some((value) => typeof value === "number" && value > 0)) ?? false
  const hasAnyValues = series.some(hasValues)
  const latencyPoints = chartPoints("llm_latency")
  // 响应时间纵轴按稳健上界压缩，越界的点要在图外说清楚，否则「超出范围」和「没有数据」长得一样。
  const latencyOutliers = latencyOverflow(latencyPoints)
  const freshAt = query.data?.data_fresh_at ?? null
  const freshAge = freshAt ? Math.max(0, Math.round((Date.now() - new Date(freshAt).getTime()) / 1000)) : null
  return <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6 lg:p-8">
    <header className="flex flex-col gap-4 border-b border-[hsl(var(--border))] pb-5 sm:flex-row sm:items-end sm:justify-between">
      <div><h2 className="text-2xl font-semibold tracking-tight">趋势</h2><p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">按时间查看平台使用量与会话结果，按北京时间统计。</p></div>
      <div className="flex flex-wrap items-center gap-2 text-sm"><Filter label="范围" options={ranges} value={selectedRange} onChange={(value) => setFilter("range", value)} /><Filter label="粒度" options={buckets.filter(([value]) => selectedRange !== "7d" || value === "day")} value={selectedBucket} onChange={(value) => setFilter("bucket", value)} /><button type="button" onClick={() => void query.refetch()} disabled={query.isFetching} className="inline-flex items-center gap-1 rounded-lg border px-3 py-2 text-xs"><RefreshCw className={query.isFetching ? "size-4 animate-spin" : "size-4"} />刷新数据（每天汇总，最多延迟 1 分钟）</button></div>
    </header>
    <p className="text-xs text-[hsl(var(--muted-foreground))]">{query.data ? (freshAge === null ? "暂无模型调用数据" : `数据更新于 ${formatAge(freshAge)}前`) : "趋势数据加载中"} · 最多展示 120 个时间点</p>
    {query.isPending ? <Loading /> : query.isError && !query.data ? <ErrorState onRetry={() => void query.refetch()} /> : query.data?.degraded && !hasAnyValues ? <ErrorState onRetry={() => void query.refetch()} /> : !hasAnyValues ? <Empty /> : <div className="grid gap-4 lg:grid-cols-2"><ChartCard bucket={selectedBucket} title="活跃用户与新建会话" primary={byMetric("active_users")} secondary={byMetric("sessions_created")}><UsersChart users={chartPoints("active_users")} sessions={chartPoints("sessions_created")} /></ChartCard><ChartCard bucket={selectedBucket} title="模型调用量与错误数" primary={byMetric("llm_calls")} secondary={byMetric("llm_errors")}><CallsChart calls={chartPoints("llm_calls")} errors={chartPoints("llm_errors")} /></ChartCard><ChartCard bucket={selectedBucket} title="会话结果分布" primary={byMetric("sessions_outcome")}><OutcomeChart data={chartPoints("sessions_outcome")} /></ChartCard><ChartCard bucket={selectedBucket} title="模型响应时间（典型值 / 较慢值）" primary={byMetric("llm_latency")} note={latencyOutliers.count > 0 ? `有 ${latencyOutliers.count} 个时间点超出坐标上限（最高 ${formatLatency(latencyOutliers.max)}），已截断显示，精确值见数据表` : undefined}><LatencyChart data={latencyPoints} /></ChartCard></div>}
    {query.isError && query.data ? <p className="text-sm text-[hsl(var(--destructive))]">刷新失败，仍显示上次成功数据。</p> : null}
  </div>
}

function Filter<T extends string>({ label, options, value, onChange }: { label: string; options: Array<[T, string]>; value: T; onChange: (value: T) => void }) { return <label className="flex items-center gap-1"><span className="text-xs text-[hsl(var(--muted-foreground))]">{label}</span><select value={value} onChange={(event) => onChange(event.target.value as T)} className="rounded-lg border bg-transparent px-2 py-2 text-xs">{options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}</select></label> }
function ChartCard({ bucket, title, primary, secondary, note, children }: { bucket: Bucket; title: string; primary?: Series; secondary?: Series; note?: string; children: ReactNode }) { const available = hasSeries(primary) || hasSeries(secondary); const projected = (item?: Series) => item ? { ...item, points: item.points.map((point) => item.available_from && bucketEndsBefore(point.t, bucket, item.available_from) ? { ...point, v: null, p50: null, p95: null } : point) } : undefined; const metadata = [primary, secondary].filter(Boolean).flatMap((item) => [item?.available_from ? `数据自 ${item.available_from} 起保留` : "", item?.basis === "daily_latency_histogram" ? "按每日预汇总的响应时间分布统计（误差不超过 2%）" : item?.basis === "daily_rollup" ? (item.metric === "active_users" ? "按每日预汇总的去重用户数统计" : "按每日预汇总统计") : item?.basis === "updated_at_approximation" ? "按会话更新时间近似统计" : "按时间范围聚合"]).filter(Boolean).filter((item, index, all) => all.indexOf(item) === index).join("；"); return <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4"><div className="mb-3 flex items-start justify-between gap-3"><div><h3 className="font-medium">{title}</h3><p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{metadata}</p>{note ? <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{note}</p> : null}</div>{primary?.error || secondary?.error ? <span className="text-xs text-[hsl(var(--destructive))]">部分统计暂不可用</span> : null}</div>{available ? children : <EmptyChart metric={primary?.metric ?? secondary?.metric} />}{available ? <CompactTable bucket={bucket} series={[projected(primary), projected(secondary)]} /> : null}</section> }
function hasSeries(item?: Series) { return Boolean(item && !item.error && item.points.length && (item.metric !== "llm_latency" || item.points.some((point) => typeof point.p50 === "number" || typeof point.p95 === "number"))) }
function bucketEndsBefore(value: string, bucket: Bucket, cutoff: string) { const start = new Date(`${value}${value.length === 10 ? "T00:00:00Z" : "-01T00:00:00Z"}`); if (Number.isNaN(start.getTime())) return false; const end = new Date(start); if (bucket === "week") end.setUTCDate(end.getUTCDate() + 6); else if (bucket === "month") end.setUTCMonth(end.getUTCMonth() + 1, 0); return end < new Date(`${cutoff}T00:00:00Z`) }
function CompactTable({ bucket, series }: { bucket: Bucket; series: Array<Series | undefined> }) { const available = series.filter((item): item is Series => hasSeries(item)); const rows = available[0]?.points ?? []; return <details className="mt-3 text-xs"><summary className="cursor-pointer text-[hsl(var(--muted-foreground))]">查看数据表</summary><div className="mt-2 max-h-48 overflow-auto"><table className="w-full text-left"><thead><tr><th>时间</th>{available.map((item) => <th key={item.metric} className="text-right">{titles[item.metric] ?? item.metric}</th>)}</tr></thead><tbody>{rows.map((point, index) => <tr key={point.t} className="border-t"><td className="py-1">{point.t}</td>{available.map((item) => { const value = item.points[index]; const expired = item.available_from && bucketEndsBefore(value?.t ?? point.t, bucket, item.available_from); const text = expired ? "不可用" : item.metric === "llm_latency" ? `${value?.p50 ?? "—"} / ${value?.p95 ?? "—"} ms` : value?.v === null ? "不可用" : value?.v ?? `${value?.completed ?? 0} / ${value?.failed ?? 0} / ${value?.interrupted ?? 0}`; return <td key={item.metric} className="py-1 text-right">{text}</td> })}</tr>)}</tbody></table></div></details> }
function EmptyChart({ metric }: { metric?: string }) { return <div className="flex h-64 items-center justify-center rounded-lg bg-[hsl(var(--muted)/0.35)] text-sm text-[hsl(var(--muted-foreground))]">{metric ? `${titles[metric] ?? "这项统计"}暂无数据` : "暂无数据"}</div> }
function Loading() { return <div className="space-y-4"><div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]"><Loader2 className="size-4 animate-spin" />正在加载趋势</div><ChartSkeleton /></div> }
function ChartSkeleton() { return <div className="grid gap-4 lg:grid-cols-2">{[1, 2, 3, 4].map((item) => <div key={item} className="h-80 animate-pulse rounded-xl bg-[hsl(var(--muted)/0.45)]" />)}</div> }
function Empty() { return <div className="rounded-xl border border-dashed p-12 text-center text-sm text-[hsl(var(--muted-foreground))]">还没有会话数据。用户开始使用后这里会出现趋势。</div> }
function ErrorState({ onRetry }: { onRetry: () => void }) { return <div className="rounded-xl border border-dashed p-12 text-center"><p className="text-sm">趋势数据加载失败</p><button type="button" onClick={onRetry} className="mt-3 rounded-lg border px-3 py-2 text-sm">重新加载</button></div> }
function formatAge(seconds: number) { if (seconds < 60) return `${seconds} 秒`; return `${Math.floor(seconds / 60)} 分钟` }

import { useQuery } from "@tanstack/react-query"
import { Activity, Database, Percent, RefreshCw } from "lucide-react"
import { useMemo, useState } from "react"
import { Redirect } from "wouter"
import { useAuthStore } from "@/agent"
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

import type { CacheStatsResponse } from "@/lib/stats-api"
import { fetchCacheStats } from "@/lib/stats-api"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/composites/toggle-group"
type Interval = "5m" | "1h" | "1d"
type Source = "ui" | "sdk" | "all"

const INTERVAL_OPTIONS: { value: Interval; label: string }[] = [
  { value: "5m", label: "5 分钟" },
  { value: "1h", label: "1 小时" },
  { value: "1d", label: "1 天" },
]

const SOURCE_OPTIONS: { value: Source; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "ui", label: "Web UI" },
  { value: "sdk", label: "SDK" },
]

const RANGE_OPTIONS = [
  { value: "1h", label: "最近 1 小时", hours: 1 },
  { value: "6h", label: "最近 6 小时", hours: 6 },
  { value: "24h", label: "最近 24 小时", hours: 24 },
  { value: "7d", label: "最近 7 天", hours: 168 },
]

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function StatCard({
  label,
  value,
  icon: Icon,
}: {
  label: string
  value: string
  icon: React.ComponentType<{ className?: string }>
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-4">
      <div className="rounded-md bg-muted p-2">
        <Icon className="h-5 w-5 text-muted-foreground" />
      </div>
      <div>
        <div className="text-sm text-muted-foreground">{label}</div>
        <div className="text-xl font-semibold">{value}</div>
      </div>
    </div>
  )
}

export function LLMObservationPage() {
  const isAdmin = useAuthStore((state) => Boolean(state.user?.is_admin))
  const [interval, setInterval_] = useState<Interval>("1h")
  const [source, setSource] = useState<Source>("all")
  const [range, setRange] = useState("24h")

  const rangeHours = (RANGE_OPTIONS.find((r) => r.value === range) ?? RANGE_OPTIONS[2]).hours

  const query = useQuery({
    queryKey: queryKeys.admin.llmCacheStats(range, interval, source),
    queryFn: () => {
      const now = new Date()
      const start = new Date(now.getTime() - rangeHours * 3600_000).toISOString()
      const end = now.toISOString()
      return fetchCacheStats({ start, end, interval, source })
    },
    refetchInterval: 60_000,
    enabled: isAdmin,
  })

  const data: CacheStatsResponse | undefined = query.data

  const chartData = useMemo(() => {
    if (!data?.timeseries) return []
    return data.timeseries.map((bucket) => ({
      time: new Date(bucket.time).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
      cacheHitRate: bucket.cache_hit_rate,
      requests: bucket.total_requests,
      promptTokens: bucket.total_prompt_tokens,
      cachedTokens: bucket.total_cached_tokens,
    }))
  }, [data])

  // hooks 必须在提前返回之前调用完，否则权限变化时 hook 数量不一致会让组件崩溃
  if (!isAdmin) return <Redirect to="/chat" />

  const summary = data?.summary

  return (
    <div className="flex h-screen bg-background text-foreground">
      <main className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-border px-6 py-4">
        <h1 className="text-lg font-semibold">LLM 观测</h1>
        <div className="flex items-center gap-2">
          {/* 单选再点一次会变成空串：这里不存在「都不选」，忽略它 */}
          <ToggleGroup
            type="single"
            aria-label="时间范围"
            value={range}
            onValueChange={(value) => value && setRange(value)}
            className="flex items-center gap-2"
          >
          {RANGE_OPTIONS.map((opt) => (
            <ToggleGroupItem
              key={opt.value}
              value={opt.value}
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                range === opt.value
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-muted/80"
              }`}
            >
              {opt.label}
            </ToggleGroupItem>
          ))}
          </ToggleGroup>
          <Button
            type="button"
            className="ml-2 rounded p-1.5 text-muted-foreground hover:bg-muted"
            onClick={() => query.refetch()}
            title="刷新"
          >
            <RefreshCw className={`h-4 w-4 ${query.isFetching ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-6">
        <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard
            label="总请求数"
            value={summary ? formatNumber(summary.total_requests) : "-"}
            icon={Activity}
          />
          <StatCard
            label="总 Token 消耗"
            value={
              summary
                ? formatNumber(summary.total_prompt_tokens + summary.total_completion_tokens)
                : "-"
            }
            icon={Database}
          />
          <StatCard
            label="缓存 Token"
            value={summary ? formatNumber(summary.total_cached_tokens) : "-"}
            icon={Database}
          />
          <StatCard
            label="平均缓存命中率"
            value={
              summary?.cache_hit_rate != null ? `${summary.cache_hit_rate}%` : "N/A"
            }
            icon={Percent}
          />
        </div>

        <div className="mb-4 flex items-center gap-4">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">粒度</span>
            <ToggleGroup
              type="single"
              aria-label="粒度"
              value={interval}
              onValueChange={(value) => value && setInterval_(value as Interval)}
              className="flex items-center gap-1.5"
            >
            {INTERVAL_OPTIONS.map((opt) => (
              <ToggleGroupItem
                key={opt.value}
                value={opt.value}
                className={`rounded px-2 py-0.5 text-xs transition ${
                  interval === opt.value
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {opt.label}
              </ToggleGroupItem>
            ))}
            </ToggleGroup>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">来源</span>
            <ToggleGroup
              type="single"
              aria-label="来源"
              value={source}
              onValueChange={(value) => value && setSource(value as Source)}
              className="flex items-center gap-1.5"
            >
            {SOURCE_OPTIONS.map((opt) => (
              <ToggleGroupItem
                key={opt.value}
                value={opt.value}
                className={`rounded px-2 py-0.5 text-xs transition ${
                  source === opt.value
                    ? "bg-primary text-primary-foreground"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {opt.label}
              </ToggleGroupItem>
            ))}
            </ToggleGroup>
          </div>
        </div>

        {query.isError ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
            加载统计数据失败，请稍后重试
          </div>
        ) : chartData.length === 0 && !query.isLoading ? (
          <div className="rounded-lg border border-border bg-muted/30 p-8 text-center text-sm text-muted-foreground">
            所选时间范围内无数据
          </div>
        ) : (
          <div className="space-y-6">
            <div className="rounded-lg border border-border bg-card p-4">
              <h3 className="mb-3 text-sm font-medium">缓存命中率 (%)</h3>
              <ResponsiveContainer width="100%" height={300}>
                <LineChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                  <XAxis dataKey="time" tick={{ fontSize: 11 }} />
                  <YAxis domain={[0, 100]} tick={{ fontSize: 11 }} unit="%" />
                  <Tooltip />
                  <Line
                    type="monotone"
                    dataKey="cacheHitRate"
                    name="缓存命中率"
                    stroke="hsl(var(--primary))"
                    strokeWidth={2}
                    dot={{ r: 2 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>

            <div className="rounded-lg border border-border bg-card p-4">
              <h3 className="mb-3 text-sm font-medium">Token 消耗</h3>
              <ResponsiveContainer width="100%" height={300}>
                <LineChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                  <XAxis dataKey="time" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Legend />
                  <Line
                    type="monotone"
                    dataKey="promptTokens"
                    name="输入 Token"
                    stroke="#8884d8"
                    strokeWidth={2}
                    dot={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="cachedTokens"
                    name="缓存 Token"
                    stroke="#82ca9d"
                    strokeWidth={2}
                    dot={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="requests"
                    name="请求数"
                    stroke="#ffc658"
                    strokeWidth={2}
                    dot={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}
      </div>
      </main>
    </div>
  )
}

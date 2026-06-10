import { useQuery } from "@tanstack/react-query"
import { Activity, Database, Percent, RefreshCw } from "lucide-react"
import { useMemo, useState } from "react"
import { useLocation } from "wouter"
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
import { StudioSharedSidebar } from "../StudioSharedSidebar"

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
    <div className="flex items-center gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div className="rounded-md bg-[hsl(var(--muted))] p-2">
        <Icon className="h-5 w-5 text-[hsl(var(--muted-foreground))]" />
      </div>
      <div>
        <div className="text-sm text-[hsl(var(--muted-foreground))]">{label}</div>
        <div className="text-xl font-semibold">{value}</div>
      </div>
    </div>
  )
}

export function LLMObservationPage() {
  const [, setLocation] = useLocation()
  const [interval, setInterval_] = useState<Interval>("1h")
  const [source, setSource] = useState<Source>("all")
  const [range, setRange] = useState("24h")

  const rangeHours = (RANGE_OPTIONS.find((r) => r.value === range) ?? RANGE_OPTIONS[2]).hours

  const query = useQuery({
    queryKey: ["cache-stats", range, interval, source],
    queryFn: () => {
      const now = new Date()
      const start = new Date(now.getTime() - rangeHours * 3600_000).toISOString()
      const end = now.toISOString()
      return fetchCacheStats({ start, end, interval, source })
    },
    refetchInterval: 60_000,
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

  const summary = data?.summary

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey="llm"
        onGoSolution={() => setLocation("/studio/prod_solution")}
        onGoAgent={() => setLocation("/studio/prod_agents")}
        onGoUser={() => setLocation("/studio/prod_users")}
        onGoWork={() => setLocation("/studio/prod_workspaces")}
        onGoSkill={() => setLocation("/studio/prod_agents/skills")}
        onGoDesign={() => setLocation("/studio/prod_agents/design")}
        onGoLLM={() => setLocation("/studio/llm-observation")}
      />
      <main className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-6 py-4">
        <h1 className="text-lg font-semibold">LLM 观测</h1>
        <div className="flex items-center gap-2">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                range === opt.value
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted)/0.8)]"
              }`}
              onClick={() => setRange(opt.value)}
            >
              {opt.label}
            </button>
          ))}
          <button
            type="button"
            className="ml-2 rounded p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            onClick={() => query.refetch()}
            title="刷新"
          >
            <RefreshCw className={`h-4 w-4 ${query.isFetching ? "animate-spin" : ""}`} />
          </button>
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
            <span className="text-xs text-[hsl(var(--muted-foreground))]">粒度</span>
            {INTERVAL_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`rounded px-2 py-0.5 text-xs transition ${
                  interval === opt.value
                    ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
                }`}
                onClick={() => setInterval_(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-[hsl(var(--muted-foreground))]">来源</span>
            {SOURCE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`rounded px-2 py-0.5 text-xs transition ${
                  source === opt.value
                    ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
                }`}
                onClick={() => setSource(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {query.isError ? (
          <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            加载统计数据失败，请稍后重试
          </div>
        ) : chartData.length === 0 && !query.isLoading ? (
          <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.3)] p-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
            所选时间范围内无数据
          </div>
        ) : (
          <div className="space-y-6">
            <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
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
                    dot={false}
                    connectNulls
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>

            <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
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

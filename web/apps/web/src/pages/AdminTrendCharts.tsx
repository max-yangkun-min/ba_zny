import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

export type TrendPoint = { t: string; v?: number | null; completed?: number; failed?: number; interrupted?: number; p50?: number | null; p95?: number | null }

const PRIMARY = "hsl(var(--primary))"
const NEUTRAL = "#7a8194"
const SUCCESS = "#2e7d5b"
const DANGER = "#b3413a"
const WARNING = "#b7791f"
const DESTRUCTIVE = "hsl(var(--destructive))"
const MUTED_FOREGROUND = "hsl(var(--muted-foreground))"

const TICK_FONT_SIZE = 11

const CHART_MARGIN = { top: 14, right: 10, bottom: 0, left: 6 }

export function formatBucketLabel(value: string): string {
  const day = /^\d{4}-(\d{2})-(\d{2})$/.exec(value)
  if (day) return `${day[1]}-${day[2]}`
  const month = /^(\d{4})-(\d{2})$/.exec(value)
  if (month) return `${month[1].slice(2)}年${Number(month[2])}月`
  return value
}

const X_AXIS_PROPS: React.ComponentProps<typeof XAxis> = {
  dataKey: "t",
  tickFormatter: formatBucketLabel,
  tick: { fontSize: TICK_FONT_SIZE, fill: MUTED_FOREGROUND },
  fontSize: TICK_FONT_SIZE,
  tickMargin: 8,
  minTickGap: 18,
  interval: "preserveStartEnd",
}

const TOOLTIP_PROPS: React.ComponentProps<typeof Tooltip> = {
  contentStyle: { background: "hsl(var(--popover))", border: "1px solid hsl(var(--border))", borderRadius: 8, padding: "6px 10px", fontSize: 12 },
  labelStyle: { color: MUTED_FOREGROUND, fontSize: 11 },
  itemStyle: { color: "hsl(var(--popover-foreground))" },
}

const LEGEND_PROPS: React.ComponentProps<typeof Legend> = {
  wrapperStyle: { fontSize: 12 },
  iconSize: 10,
}

function ChartFrame({ children }: { children: React.ReactNode }) {
  return <div className="h-64 w-full"><ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer></div>
}

type ChartRow = Record<string, string | number | null>

function alignSeries(primary: TrendPoint[], secondary: TrendPoint[], key: string): ChartRow[] {
  const secondaryByTime = new Map(secondary.map((point) => [point.t, point.v ?? null]))
  const primaryByTime = new Map(primary.map((point) => [point.t, point.v ?? null]))
  const axis = primary.length ? primary : secondary
  return axis.map((point) => ({ t: point.t, v: primaryByTime.get(point.t) ?? null, [key]: secondaryByTime.get(point.t) ?? null }))
}

export function UsersChart({ users, sessions }: { users: TrendPoint[]; sessions: TrendPoint[] }) {
  const data = alignSeries(users, sessions, "sessions")
  return (
    <ChartFrame>
      <LineChart data={data} margin={CHART_MARGIN}>
        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" yAxisId="users" />
        <XAxis {...X_AXIS_PROPS} />
        <YAxis yAxisId="users" allowDecimals={false} width={48} tickMargin={6} tick={{ fontSize: TICK_FONT_SIZE, fill: PRIMARY }} label={{ value: "活跃用户", angle: -90, position: "insideLeft", fill: PRIMARY, fontSize: 10 }} />
        <YAxis yAxisId="sessions" orientation="right" allowDecimals={false} width={48} tickMargin={6} tick={{ fontSize: TICK_FONT_SIZE, fill: NEUTRAL }} label={{ value: "新建会话", angle: 90, position: "insideRight", fill: NEUTRAL, fontSize: 10 }} />
        <Tooltip {...TOOLTIP_PROPS} />
        <Legend {...LEGEND_PROPS} />
        <Line yAxisId="users" type="monotone" dataKey="v" name="活跃用户" stroke={PRIMARY} strokeWidth={2} dot={false} />
        <Line yAxisId="sessions" type="monotone" dataKey="sessions" name="新建会话" stroke={NEUTRAL} strokeWidth={2} dot={false} />
      </LineChart>
    </ChartFrame>
  )
}

export function CallsChart({ calls, errors }: { calls: TrendPoint[]; errors: TrendPoint[] }) {
  const data = alignSeries(calls, errors, "errors")
  return (
    <ChartFrame>
      <ComposedChart data={data} margin={CHART_MARGIN}>
        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
        <XAxis {...X_AXIS_PROPS} />
        <YAxis allowDecimals={false} width={48} tickMargin={6} tick={{ fontSize: TICK_FONT_SIZE }} />
        <Tooltip {...TOOLTIP_PROPS} />
        <Legend {...LEGEND_PROPS} />
        <Bar dataKey="v" name="调用量" fill={PRIMARY} />
        <Line type="monotone" dataKey="errors" name="错误数" stroke={DESTRUCTIVE} strokeWidth={2} dot={false} />
      </ComposedChart>
    </ChartFrame>
  )
}

export function OutcomeChart({ data }: { data: TrendPoint[] }) {
  return (
    <ChartFrame>
      <ComposedChart data={data} margin={CHART_MARGIN}>
        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
        <XAxis {...X_AXIS_PROPS} />
        <YAxis allowDecimals={false} width={40} tickMargin={6} tick={{ fontSize: TICK_FONT_SIZE }} />
        <Tooltip {...TOOLTIP_PROPS} />
        <Legend {...LEGEND_PROPS} />
        <Bar dataKey="completed" stackId="outcome" name="完成" fill={SUCCESS} />
        <Bar dataKey="failed" stackId="outcome" name="失败" fill={DANGER} />
        <Bar dataKey="interrupted" stackId="outcome" name="中断" fill={WARNING} />
      </ComposedChart>
    </ChartFrame>
  )
}

export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return "—"
  if (ms < 1_000) return `${Math.round(ms)} ms`
  const scaled = ms / (ms >= 60_000 ? 60_000 : 1_000)
  return `${(scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)).replace(/\.0$/, "")} ${ms >= 60_000 ? "分" : "s"}`
}

function niceCeil(value: number): number {
  if (!(value > 0)) return 1
  const magnitude = 10 ** Math.floor(Math.log10(value))
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((candidate) => value / magnitude <= candidate) ?? 10
  return step * magnitude
}

export function latencyBound(points: TrendPoint[]): number {
  const values: number[] = []
  for (const point of points) {
    for (const value of [point.p50, point.p95]) {
      if (typeof value === "number" && Number.isFinite(value)) values.push(value)
    }
  }
  if (!values.length) return 1
  values.sort((left, right) => left - right)
  const quartile = (fraction: number) => values[Math.min(values.length - 1, Math.floor(values.length * fraction))]
  const fence = quartile(0.75) + 3 * (quartile(0.75) - quartile(0.25))
  const inliers = values.filter((value) => value <= fence)
  return niceCeil((inliers.length ? inliers[inliers.length - 1] : values[values.length - 1]) * 1.1)
}

export function latencyOverflow(points: TrendPoint[], bound = latencyBound(points)): { bound: number; count: number; max: number } {
  let count = 0
  let max = 0
  for (const point of points) {
    for (const value of [point.p50, point.p95]) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue
      if (value > max) max = value
      if (value > bound) count += 1
    }
  }
  return { bound, count, max }
}

export function LatencyChart({ data }: { data: TrendPoint[] }) {
  const bound = latencyBound(data)
  const rows = data.map((point) => {
    const p50 = typeof point.p50 === "number" && Number.isFinite(point.p50) ? point.p50 : null
    const p95 = typeof point.p95 === "number" && Number.isFinite(point.p95) ? point.p95 : null
    return { t: point.t, p50, p95, p50Plot: p50 === null ? null : Math.min(p50, bound), p95Plot: p95 === null ? null : Math.min(p95, bound) }
  })
  const latencyTooltip: React.ComponentProps<typeof Tooltip>["formatter"] = (_value, name, item) => {
    const row = item?.payload as { p50?: number | null; p95?: number | null } | undefined
    const real = item?.dataKey === "p50Plot" ? row?.p50 : row?.p95
    return [typeof real === "number" ? formatLatency(real) : "—", name]
  }
  const overflowDot = (realKey: "p50" | "p95", color: string) => (props: { cx?: number; cy?: number; payload?: ChartRow }) => {
    const real = props.payload?.[realKey]
    if (typeof real !== "number" || real <= bound || props.cx === undefined || props.cy === undefined) return null
    return <polygon points={`${props.cx},${props.cy - 5} ${props.cx - 4},${props.cy + 3} ${props.cx + 4},${props.cy + 3}`} fill={color} />
  }
  return (
    <ChartFrame>
      <LineChart data={rows} margin={CHART_MARGIN}>
        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
        <XAxis {...X_AXIS_PROPS} />
        <YAxis domain={[0, bound]} allowDecimals={false} width={52} tickMargin={6} tick={{ fontSize: TICK_FONT_SIZE }} tickFormatter={formatLatency} />
        <Tooltip {...TOOLTIP_PROPS} formatter={latencyTooltip} />
        <Legend {...LEGEND_PROPS} />
        <Line type="monotone" dataKey="p50Plot" name="典型响应时间" stroke={PRIMARY} strokeWidth={2} dot={overflowDot("p50", PRIMARY)} />
        <Line type="monotone" dataKey="p95Plot" name="较慢响应时间" stroke={WARNING} strokeWidth={2} dot={overflowDot("p95", WARNING)} />
      </LineChart>
    </ChartFrame>
  )
}

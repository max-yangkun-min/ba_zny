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

// 系列配色沿用既有令牌，四张图共用一份，免得同一条序列在两个卡片里长得不一样。
const PRIMARY = "hsl(var(--primary))"
const NEUTRAL = "#7a8194"
const SUCCESS = "#2e7d5b"
const DANGER = "#b3413a"
const WARNING = "#b7791f"
const DESTRUCTIVE = "hsl(var(--destructive))"
const MUTED_FOREGROUND = "hsl(var(--muted-foreground))"

const TICK_FONT_SIZE = 11

// 上方留白给超界标记，左右留白给轴标签的横向空间，缺一个就会把标签裁掉。
const CHART_MARGIN = { top: 14, right: 10, bottom: 0, left: 6 }

/**
 * 横轴标签：日/周桶的 `YYYY-MM-DD` 只留 `MM-DD`，月桶的 `YYYY-MM` 留 `YY年M月`。
 * 30 个点是常态，全量日期一定会叠字。
 */
export function formatBucketLabel(value: string): string {
  const day = /^\d{4}-(\d{2})-(\d{2})$/.exec(value)
  if (day) return `${day[1]}-${day[2]}`
  const month = /^(\d{4})-(\d{2})$/.exec(value)
  if (month) return `${month[1].slice(2)}年${Number(month[2])}月`
  return value
}

/** 四张图共用的横轴：短标签 + 抽稀，首末两个刻度一定保留。 */
const X_AXIS_PROPS: React.ComponentProps<typeof XAxis> = {
  dataKey: "t",
  tickFormatter: formatBucketLabel,
  tick: { fontSize: TICK_FONT_SIZE, fill: MUTED_FOREGROUND },
  fontSize: TICK_FONT_SIZE,
  tickMargin: 8,
  minTickGap: 18,
  interval: "preserveStartEnd",
}

/** 四张图共用的浮层：默认样式是白底黑字，深色主题下必须显式跟随令牌。 */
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

/**
 * 主序列决定横轴，另一条按 `t` 对齐，缺的点补 `null`——线会断开，而不是被拉直。
 * 主序列为空时退回副序列，页面上"只有错误数没有调用量"时也不至于画出空图。
 */
function alignSeries(primary: TrendPoint[], secondary: TrendPoint[], key: string): ChartRow[] {
  const secondaryByTime = new Map(secondary.map((point) => [point.t, point.v ?? null]))
  const primaryByTime = new Map(primary.map((point) => [point.t, point.v ?? null]))
  const axis = primary.length ? primary : secondary
  return axis.map((point) => ({ t: point.t, v: primaryByTime.get(point.t) ?? null, [key]: secondaryByTime.get(point.t) ?? null }))
}

/**
 * 活跃用户和新建会话差一个数量级，共用一根轴会把活跃用户压成贴底直线。
 * 所以两条序列各配一根线性轴：颜色、刻度、轴标签三者一一对应。
 */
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

/** 自适应单位：`320 ms` / `12.4 s` / `3.2 分`，整数不带多余的 `.0`。 */
export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return "—"
  if (ms < 1_000) return `${Math.round(ms)} ms`
  const scaled = ms / (ms >= 60_000 ? 60_000 : 1_000)
  // 三位数以上再保留小数没有信息量，只会把轴撑宽。
  return `${(scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)).replace(/\.0$/, "")} ${ms >= 60_000 ? "分" : "s"}`
}

/** 向上取整到 1/1.5/2/2.5/3/4/5/6/8/10 × 10^n，刻度值才不至于出现 34718 这种。 */
function niceCeil(value: number): number {
  if (!(value > 0)) return 1
  const magnitude = 10 ** Math.floor(Math.log10(value))
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((candidate) => value / magnitude <= candidate) ?? 10
  return step * magnitude
}

/**
 * 纵轴上界：先按四分位距外限（Q3 + 3×IQR）把尖峰摘出去，再拿剩下的最大值乘余量、向上取整到圆整刻度。
 * 直接用最大值或 90 分位都不行——前者一个 9 分钟的尖峰就能把所有正常点压成贴底直线，
 * 后者在点少的时候（月桶只有 3 个点）退化成最大值本身。
 * 上界之下的点全是正常点，正常点里的最大 p50 一定在界内；被摘掉的尖峰由上界外的三角标记负责可见。
 */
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

/**
 * 上界之外的数据点：返回上界、越界的值个数和真实最大值，供调用方在图外补充说明。
 * `count` 按值计（同一时间点的 p50 和 p95 都越界就算 2）。
 */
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
  // 越界值压平到上界：曲线仍然连续，坐标不会被一个尖峰扯变形；真实值留在 tooltip 里。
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
  // 被压平的点补一个三角标记，否则"超出坐标范围"和"没有数据"在图上一模一样。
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

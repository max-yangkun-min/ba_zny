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

function ChartFrame({ children }: { children: React.ReactNode }) {
  return <div className="h-64 w-full"> <ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer></div>
}

export function UsersChart({ users, sessions }: { users: TrendPoint[]; sessions: TrendPoint[] }) {
  const sessionByTime = new Map(sessions.map((point) => [point.t, point.v ?? null]))
  const axis = users.length ? users : sessions
  const usersByTime = new Map(users.map((point) => [point.t, point.v ?? null]))
  const data = axis.map((point) => ({ ...point, v: usersByTime.get(point.t) ?? null, sessions: sessionByTime.get(point.t) ?? null }))
  return <ChartFrame><LineChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={0.25} /><XAxis dataKey="t" /><YAxis allowDecimals={false} /><Tooltip /><Legend /><Line type="monotone" dataKey="v" name="活跃用户" stroke="hsl(var(--primary))" dot={false} /><Line type="monotone" dataKey="sessions" name="新建会话" stroke="#7a8194" dot={false} /></LineChart></ChartFrame>
}

export function CallsChart({ calls, errors }: { calls: TrendPoint[]; errors: TrendPoint[] }) {
  const errorsByTime = new Map(errors.map((point) => [point.t, point.v ?? null]))
  const axis = calls.length ? calls : errors
  const callsByTime = new Map(calls.map((point) => [point.t, point.v ?? null]))
  const data = axis.map((point) => ({ ...point, v: callsByTime.get(point.t) ?? null, errors: errorsByTime.get(point.t) ?? null }))
  return <ChartFrame><ComposedChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={0.25} /><XAxis dataKey="t" /><YAxis allowDecimals={false} /><Tooltip /><Legend /><Bar dataKey="v" name="调用量" fill="hsl(var(--primary))" /><Line type="monotone" dataKey="errors" name="错误数" stroke="hsl(var(--destructive))" dot={false} /></ComposedChart></ChartFrame>
}

export function OutcomeChart({ data }: { data: TrendPoint[] }) {
  return <ChartFrame><ComposedChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={0.25} /><XAxis dataKey="t" /><YAxis allowDecimals={false} /><Tooltip /><Legend /><Bar dataKey="completed" stackId="outcome" name="完成" fill="#2e7d5b" /><Bar dataKey="failed" stackId="outcome" name="失败" fill="#b3413a" /><Bar dataKey="interrupted" stackId="outcome" name="中断" fill="#b7791f" /></ComposedChart></ChartFrame>
}

export function LatencyChart({ data }: { data: TrendPoint[] }) {
  const formatMilliseconds = (value: number | string) => `${value} ms`
  return <ChartFrame><LineChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={0.25} /><XAxis dataKey="t" /><YAxis tickFormatter={formatMilliseconds} /><Tooltip formatter={(value) => formatMilliseconds(value as number)} /><Legend /><Line type="monotone" dataKey="p50" name="典型响应时间" stroke="hsl(var(--primary))" dot={false} /><Line type="monotone" dataKey="p95" name="较慢响应时间" stroke="#b7791f" dot={false} /></LineChart></ChartFrame>
}

import { useQuery } from "@tanstack/react-query"
import { Activity, RefreshCw } from "lucide-react"
import { apiFetch } from "@/agent/api/client"

type Point = { day: string; event: string; surface: string; count: number; helpful_count?: number }
type Analytics = { configured: boolean; days: number; points: Point[]; error?: string | null }

const labels: Record<string, string> = {
  chat_run_started: "开始运行", chat_run_completed: "运行完成", followup_suggestions_shown: "建议展示",
  followup_suggestion_adopted: "建议采纳", result_feedback_shown: "评分展示", result_feedback_submitted: "评分提交",
  final_artifacts_shown: "成果展示", artifact_opened: "成果打开", artifact_download_started: "下载开始",
  artifact_download_succeeded: "下载成功", factory_entry_opened: "工厂入口", factory_work_started: "工厂开工",
  factory_project_saved: "项目保存", factory_project_opened: "项目打开", factory_preview_reachable: "预览可达",
  factory_preview_opened: "预览打开",
}

export function AnalyticsDashboard() {
  const query = useQuery({ queryKey: ["admin-analytics"], queryFn: () => apiFetch<Analytics>("/api/admin/analytics") })
  const points = query.data?.points ?? []
  const surfaces = ["chat", "software_factory"] as const
  const totals = points.reduce<Record<string, number>>((acc, point) => { acc[`${point.surface}:${point.event}`] = (acc[`${point.surface}:${point.event}`] ?? 0) + point.count; return acc }, {})
  const helpful = points.reduce<Record<string, number>>((acc, point) => { acc[point.surface] = (acc[point.surface] ?? 0) + (point.helpful_count ?? 0); return acc }, {})
  const max = Math.max(1, ...Object.values(totals))
  const rate = (surface: string, numerator: string, denominator: string) => {
    const n = totals[`${surface}:${numerator}`] ?? 0
    const d = totals[`${surface}:${denominator}`] ?? 0
    return d ? `${Math.round(n / d * 100)}%` : "—"
  }
  const metrics = surfaces.flatMap((surface) => [
    [`${surface === "chat" ? "普通对话" : "软件工厂"} · 运行完成率`, rate(surface, "chat_run_completed", "chat_run_started")],
    [`${surface === "chat" ? "普通对话" : "软件工厂"} · 建议采纳率`, rate(surface, "followup_suggestion_adopted", "followup_suggestions_shown")],
    [`${surface === "chat" ? "普通对话" : "软件工厂"} · 反馈参与率`, rate(surface, "result_feedback_submitted", "result_feedback_shown")],
    [`${surface === "chat" ? "普通对话" : "软件工厂"} · 结果满意率`, totals[`${surface}:result_feedback_submitted`] ? `${Math.round((helpful[surface] ?? 0) / totals[`${surface}:result_feedback_submitted`] * 100)}%` : "—"],
  ])
  return <div className="mx-auto max-w-6xl space-y-6 p-6">
    <div className="flex items-start justify-between gap-4"><div><h2 className="flex items-center gap-2 text-lg font-semibold"><Activity size={20} />埋点看板</h2><p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">最近 30 天内置 Web 已有行为的汇总，仅展示聚合数据。</p></div><button type="button" onClick={() => void query.refetch()} className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm"><RefreshCw size={14} />刷新</button></div>
    {query.isPending ? <p className="text-sm text-muted-foreground">正在加载埋点数据…</p> : query.data?.error ? <p className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800">{query.data.error}</p> : !query.data?.configured ? <p className="rounded-md border p-6 text-sm text-muted-foreground">尚未配置 PostHog 管理查询凭据，暂时无法读取线上埋点。离线部署不受影响。</p> : points.length === 0 ? <p className="rounded-md border p-6 text-sm text-muted-foreground">最近 30 天暂无埋点数据。</p> : <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{metrics.map(([label, value]) => <div key={label} className="rounded-lg border bg-[hsl(var(--card))] p-4"><div className="text-sm text-muted-foreground">{label}</div><div className="mt-2 text-2xl font-semibold">{value}</div><div className="mt-3 h-2 rounded-full bg-[hsl(var(--muted))]"><div className="h-2 rounded-full bg-[hsl(var(--primary))]" style={{ width: value === "—" ? "0%" : value }} /></div></div>)}</div>
      <div className="rounded-lg border bg-[hsl(var(--card))] p-4"><h3 className="font-medium">行为趋势</h3><div className="mt-4 flex h-40 items-end gap-1 overflow-x-auto">{points.map((point, index) => <div key={`${point.day}-${point.event}-${point.surface}-${index}`} title={`${point.day} · ${labels[point.event] ?? point.event} · ${point.count}`} className="min-w-2 rounded-t bg-[hsl(var(--primary)/0.7)]" style={{ height: `${Math.max(4, point.count / max * 100)}%` }} />)}</div><p className="mt-2 text-xs text-muted-foreground">每根柱代表一个行为在一天内的聚合次数；详细数值见下表。</p></div>
      <section className="rounded-lg border"><div className="border-b p-4"><h3 className="font-medium">按日期与使用场景</h3><p className="mt-1 text-xs text-muted-foreground">数据来自已有显式白名单事件，场景分为普通对话和软件工厂。</p></div><div className="max-h-[30rem] overflow-auto"><table className="w-full text-left text-sm"><thead className="sticky top-0 bg-[hsl(var(--card))] text-muted-foreground"><tr><th className="p-3">日期</th><th className="p-3">行为</th><th className="p-3">场景</th><th className="p-3 text-right">次数</th></tr></thead><tbody>{points.map((point, index) => <tr key={`${point.day}-${point.event}-${point.surface}-${index}`} className="border-t"><td className="p-3 whitespace-nowrap">{point.day}</td><td className="p-3">{labels[point.event] ?? point.event}</td><td className="p-3">{point.surface === "software_factory" ? "软件工厂" : point.surface === "chat" ? "普通对话" : "其他"}</td><td className="p-3 text-right font-medium">{point.count.toLocaleString()}</td></tr>)}</tbody></table></div></section>
    </>}
  </div>
}

import {
  publishedAppsApi,
  type PublishedApp,
  type PublishedAppStatus,
} from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, BarChart3, ExternalLink, Loader2, RefreshCw, Rocket, Trash2, X } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"

const STATUS_LABELS: Record<PublishedAppStatus, string> = {
  running: "运行中",
  restarting: "重启中",
  exited: "已停止",
}

const STATUS_CLASS: Record<PublishedAppStatus, string> = {
  running: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-[hsl(var(--swf-success)/0.3)]",
  restarting: "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-[hsl(var(--swf-warning)/0.3)]",
  exited: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] ring-[hsl(var(--border))]",
}

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
})

function resolveAppUrl(url: string): string {
  if (typeof window === "undefined") return url
  return url.replace("{HOST}", window.location.hostname)
}

function formatCreatedAt(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "-"
  const millis = value > 10_000_000_000 ? value : value * 1000
  return DATE_TIME_FORMATTER.format(new Date(millis))
}

export function PublishedAppsPage() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [confirmingApp, setConfirmingApp] = useState<PublishedApp | null>(null)
  const [analyticsApp, setAnalyticsApp] = useState<PublishedApp | null>(null)

  const { data, isError, isFetching, isPending, refetch } = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
  })

  const apps = useMemo(() => data ?? [], [data])
  const sortedApps = useMemo(
    () => [...apps].sort((a, b) => b.created_at - a.created_at),
    [apps],
  )

  const unpublishMutation = useMutation({
    mutationFn: ({ sessionId, appName, deploymentSource }: {
      sessionId: string
      appName?: string
      deploymentSource?: PublishedApp["deployment_source"]
    }) => publishedAppsApi.unpublishApp(sessionId, appName, deploymentSource),
    onSuccess: async () => {
      setConfirmingApp(null)
      await queryClient.invalidateQueries({ queryKey: ["published-apps"] })
      toast.success("应用已下线")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "下线失败")
    },
  })

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <div className="mx-auto flex w-full max-w-7xl flex-col px-6 py-8">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[hsl(var(--border))] pb-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => navigate("/chat")}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              aria-label="返回主页"
              title="返回主页"
            >
              <ArrowLeft size={16} />
            </button>
            <div>
              <h1 className="text-2xl font-semibold">我发布的应用</h1>
              <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                查看当前账号已上线的应用，并在需要时下线。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void refetch()}
            disabled={isFetching}
            className="inline-flex items-center gap-2 rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-60"
          >
            {isFetching ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
            刷新
          </button>
        </div>

        <main className="mt-6 min-h-[calc(100vh-9rem)] overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          {isPending ? (
            <LoadingState />
          ) : isError ? (
            <EmptyState title="应用列表加载失败" />
          ) : sortedApps.length === 0 ? (
            <EmptyState title="暂无已发布应用" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-left">
                <thead className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 text-xs text-[hsl(var(--muted-foreground))]">
                  <tr>
                    <th className="px-5 py-3 font-medium">应用</th>
                    <th className="px-5 py-3 font-medium">访问地址</th>
                    <th className="px-5 py-3 font-medium">上线时间</th>
                    <th className="px-5 py-3 font-medium">运行状态</th>
                    <th className="px-5 py-3 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[hsl(var(--border))]">
                  {sortedApps.map((app) => (
                    <PublishedAppRow
                      key={app.session_id}
                      app={app}
                      onUnpublish={() => setConfirmingApp(app)}
                      onAnalytics={() => setAnalyticsApp(app)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </main>
      </div>

      {analyticsApp ? (
        <AnalyticsDialog app={analyticsApp} onClose={() => setAnalyticsApp(null)} />
      ) : null}

      {confirmingApp ? (
        <UnpublishDialog
          app={confirmingApp}
          busy={unpublishMutation.isPending}
          onCancel={() => setConfirmingApp(null)}
          onConfirm={() =>
            unpublishMutation.mutate({
              sessionId: confirmingApp.session_id,
              appName: confirmingApp.name,
              deploymentSource: confirmingApp.deployment_source,
            })
          }
        />
      ) : null}
    </div>
  )
}

function PublishedAppRow({
  app,
  onUnpublish,
  onAnalytics,
}: {
  app: PublishedApp
  onUnpublish: () => void
  onAnalytics: () => void
}) {
  const url = resolveAppUrl(app.url)
  const disabledLink = app.status !== "running"

  return (
    <tr className="text-sm">
      <td className="px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--muted))] text-base">
            {app.icon || <Rocket size={16} />}
          </div>
          <div className="min-w-0">
            <div className="truncate font-medium">{app.name || "未命名应用"}</div>
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
              {app.session_id}
            </div>
          </div>
        </div>
      </td>
      <td className="px-5 py-4">
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          aria-disabled={disabledLink}
          className={`inline-flex max-w-[24rem] items-center gap-1.5 truncate rounded-md px-2 py-1 text-sm ${
            disabledLink
              ? "pointer-events-none text-[hsl(var(--muted-foreground))]"
              : "text-[hsl(var(--primary))] hover:bg-[hsl(var(--accent))]"
          }`}
        >
          <span className="truncate">{url}</span>
          <ExternalLink size={14} className="shrink-0" />
        </a>
      </td>
      <td className="px-5 py-4 text-[hsl(var(--muted-foreground))]">
        {formatCreatedAt(app.created_at)}
      </td>
      <td className="px-5 py-4">
        <span
          className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ring-1 ${STATUS_CLASS[app.status]}`}
        >
          {STATUS_LABELS[app.status]}
        </span>
      </td>
      <td className="px-5 py-4 text-right">
        <button
          type="button"
          onClick={onAnalytics}
          className="mr-2 inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-[hsl(var(--primary))] hover:bg-[hsl(var(--accent))]"
        >
          <BarChart3 size={14} />
          访问数据
        </button>
        {app.deployment_present !== false ? (
          <button
            type="button"
            onClick={onUnpublish}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive))]/10"
          >
            <Trash2 size={14} />
            下线
          </button>
        ) : null}
      </td>
    </tr>
  )
}

function LoadingState() {
  return (
    <div className="flex min-h-[18rem] items-center justify-center text-[hsl(var(--muted-foreground))]">
      <Loader2 size={18} className="mr-2 animate-spin" />
      加载中
    </div>
  )
}

function EmptyState({ title }: { title: string }) {
  return (
    <div className="flex min-h-[18rem] flex-col items-center justify-center text-center">
      <Rocket size={28} className="text-[hsl(var(--muted-foreground))]" />
      <div className="mt-3 text-sm font-medium">{title}</div>
    </div>
  )
}

function UnpublishDialog({
  app,
  busy,
  onCancel,
  onConfirm,
}: {
  app: PublishedApp
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
      <div className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
          <h2 className="text-base font-semibold">下线应用</h2>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
            aria-label="关闭"
            title="关闭"
          >
            <X size={16} />
          </button>
        </div>
        <div className="px-5 py-4 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
          确认下线「<span className="font-medium text-[hsl(var(--foreground))]">{app.name}</span>」？
          下线后访问地址将不可用。
        </div>
        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm hover:bg-[hsl(var(--accent))] disabled:opacity-60"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-md bg-[hsl(var(--destructive))] px-3 py-2 text-sm font-medium text-[hsl(var(--destructive-foreground))] disabled:opacity-60"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
            下线
          </button>
        </div>
      </div>
    </div>
  )
}

function AnalyticsDialog({ app, onClose }: { app: PublishedApp; onClose: () => void }) {
  const { data: summary, isPending: summaryPending } = useQuery({
    queryKey: ["published-app-analytics-summary", app.analytics_app_id],
    queryFn: () => publishedAppsApi.getAnalyticsSummary(app.analytics_app_id ?? ""),
    enabled: Boolean(app.analytics_app_id),
  })
  const { data: series, isPending: seriesPending, isError: seriesError } = useQuery({
    queryKey: ["published-app-analytics-series", app.analytics_app_id],
    queryFn: () => publishedAppsApi.getAnalyticsTimeseries(app.analytics_app_id ?? "", 7),
    enabled: Boolean(app.analytics_app_id),
  })
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
      <div className="w-full max-w-2xl rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
          <div><h2 className="text-base font-semibold">访问数据</h2><p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{app.name}</p></div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]" aria-label="关闭"><X size={16} /></button>
        </div>
        {!app.analytics_app_id ? <EmptyState title="该应用暂未启用访问统计" /> : summaryPending ? <LoadingState /> : summary ? (
          <div className="p-5">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Metric label={`${summary.period_days} 天访客`} value={summary.visitors} />
              <Metric label={`${summary.period_days} 天访问`} value={summary.page_views} />
              <Metric
                label="最近 7 天"
                value={seriesPending ? "加载中" : seriesError ? "暂不可用" : series?.items.reduce((sum, item) => sum + item.page_views, 0) ?? 0}
              />
              <Metric label="状态" value={app.status === "running" ? "运行中" : "已停止"} />
            </div>
            <div className="mt-5 rounded-md border border-[hsl(var(--border))] p-4">
              <div className="mb-3 text-sm font-medium">最近 7 天</div>
              <div className="space-y-2 text-xs">
                {seriesPending ? <div className="text-[hsl(var(--muted-foreground))]">趋势加载中</div> : seriesError ? <div className="text-[hsl(var(--muted-foreground))]">趋势暂不可用</div> : (series?.items ?? []).map((item) => <div key={item.date} className="flex items-center gap-3"><span className="w-24 text-[hsl(var(--muted-foreground))]">{item.date}</span><div className="h-2 flex-1 rounded bg-[hsl(var(--muted))]"><div className="h-2 rounded bg-[hsl(var(--primary))]" style={{ width: `${Math.min(100, item.page_views * 10)}%` }} /></div><span className="w-20 text-right">{item.page_views} 次 / {item.visitors} 人</span></div>)}
                {!seriesPending && !seriesError && (series?.items.length ?? 0) === 0 ? <div className="text-[hsl(var(--muted-foreground))]">暂无访问数据</div> : null}
              </div>
            </div>
          </div>
        ) : <EmptyState title="访问数据暂不可用" />}
      </div>
    </div>
  )
}

function Metric({ label, value }: { label: string; value: number | string }) {
  return <div className="rounded-md border border-[hsl(var(--border))] p-3"><div className="text-xs text-[hsl(var(--muted-foreground))]">{label}</div><div className="mt-1 text-xl font-semibold">{value}</div></div>
}

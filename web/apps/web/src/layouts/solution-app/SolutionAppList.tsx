import type { SolutionAppUiConfig, SolutionAppState } from "@/agent"
import { apiFetchText, sessionsApi } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { useLocation } from "wouter"
import { solutionRouteSegment, solutionSessionListFilter } from "@/lib/solution-route"
import { SolutionAppHeader } from "./SolutionAppHeader"

type Props = {
  solutionId: string
  registryId: string | null
  navigationSuffix: string
  uiConfig: SolutionAppUiConfig
}

export function SolutionAppList({ solutionId, registryId, navigationSuffix, uiConfig }: Props) {
  const [, navigate] = useLocation()
  const { data, isLoading } = useQuery({
    queryKey: ["solution-app-sessions", solutionId, registryId],
    queryFn: () =>
      sessionsApi.listSessionsPaginated({
        limit: 50,
        offset: 0,
        ...solutionSessionListFilter(solutionId, registryId),
      }),
  })

  const sessions = data?.items ?? []

  return (
    <div className="flex h-screen flex-col bg-background">
      <SolutionAppHeader
        uiConfig={uiConfig}
        title={uiConfig.list.title}
        rightSlot={
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() =>
                navigate(`/sol/${solutionRouteSegment(solutionId)}/new${navigationSuffix}`)
              }
              className="flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground shadow-sm transition hover:bg-primary/90"
            >
              <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              {uiConfig.list.create_button}
            </button>
          </div>
        }
      />
      <div className="flex-1 overflow-y-auto p-8">
        {isLoading ? (
          <div className="flex items-center justify-center py-20 text-sm text-muted-foreground">加载中...</div>
        ) : sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-center">
            <p className="text-sm text-muted-foreground">暂无项目</p>
            <button
              type="button"
              onClick={() =>
                navigate(`/sol/${solutionRouteSegment(solutionId)}/new${navigationSuffix}`)
              }
              className="mt-4 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
            >
              {uiConfig.list.create_button}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 xl:grid-cols-3">
            {sessions.map((session) => (
              <SessionCard
                key={session.id}
                sessionId={session.id}
                intent={session.intent}
                status={session.status}
                updatedAt={session.updated_at}
                solutionId={solutionId}
                cardConfig={uiConfig.list.card}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function SessionCard({
  sessionId,
  intent,
  status,
  updatedAt,
  solutionId,
  cardConfig,
}: {
  sessionId: string
  intent: string
  status: string
  updatedAt: string
  solutionId: string
  cardConfig?: SolutionAppUiConfig["list"]["card"]
}) {
  const [, navigate] = useLocation()
  const { data: appState } = useQuery({
    queryKey: ["solution-app-state", sessionId],
    queryFn: async () => {
      try {
        const text = await apiFetchText(
          `/api/sessions/${sessionId}/files/${encodeURIComponent(".ui/state.json")}`,
        )
        return JSON.parse(text) as SolutionAppState
      } catch {
        return null
      }
    },
    staleTime: 30_000,
  })

  const statusLabel =
    status === "running" ? "运行中" : status === "waiting_for_input" ? "等待输入" : status === "created" ? "已创建" : "已完成"
  const statusColor =
    status === "running"
      ? "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-400"
      : status === "waiting_for_input"
        ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-400"
        : "border-border bg-muted text-muted-foreground"

  const stats = cardConfig?.stats
    ?.map((stat) => {
      const metaKey = stat.value.replace("$.meta.", "")
      const metaEntry = appState?.meta?.[metaKey]
      return metaEntry ? { label: stat.label, value: metaEntry.value, color: stat.color } : null
    })
    .filter(Boolean)

  return (
    <button
      type="button"
      onClick={() => navigate(`/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}`)}
      className="block w-full cursor-pointer rounded-xl border border-border bg-card p-6 text-left transition hover:-translate-y-0.5 hover:shadow-lg"
    >
      <div className="mb-4 flex items-start justify-between">
        <span className={`rounded-full border px-2 py-0.5 text-[0.7rem] font-medium ${statusColor}`}>
          {statusLabel}
        </span>
        <span className="text-xs text-muted-foreground">{formatRelativeTime(updatedAt)}</span>
      </div>
      <h3 className="mb-2 text-base font-semibold leading-snug text-foreground">{intent || "未命名项目"}</h3>

      {stats && stats.length > 0 && (
        <div className="mb-4 grid grid-cols-3 gap-3">
          {stats.map(
            (s) =>
              s && (
                <div key={s.label} className="rounded-lg bg-muted p-2 text-center">
                  <div className="text-lg font-bold text-foreground">{s.value}</div>
                  <div className="text-xs text-muted-foreground">{s.label}</div>
                </div>
              ),
          )}
        </div>
      )}
    </button>
  )
}

function formatRelativeTime(isoStr: string): string {
  try {
    const date = new Date(isoStr)
    const now = new Date()
    const diffMs = now.getTime() - date.getTime()
    const diffMin = Math.floor(diffMs / 60_000)
    if (diffMin < 1) return "刚刚"
    if (diffMin < 60) return `${diffMin} 分钟前`
    const diffHour = Math.floor(diffMin / 60)
    if (diffHour < 24) return `${diffHour} 小时前`
    const diffDay = Math.floor(diffHour / 24)
    if (diffDay < 7) return `${diffDay} 天前`
    return date.toLocaleDateString("zh-CN")
  } catch {
    return isoStr
  }
}

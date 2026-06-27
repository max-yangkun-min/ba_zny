import {
  buildMessageContent,
  getSocket,
  publishedAppsApi,
  sessionsApi,
  type PublishedApp,
  type PublishedAppStatus,
  type SessionInfo,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Trash2,
} from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"

const VIBE_CODING_V2_SOLUTION_ID = "vibe-coding-v2"
const INITIAL_MESSAGE_SENT_KEY_PREFIX = "solution_initial_message_sent:"
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
})

const APP_STATUS_LABELS: Record<PublishedAppStatus, string> = {
  running: "运行中",
  restarting: "重启中",
  exited: "已停止",
}

const APP_STATUS_CLASS: Record<PublishedAppStatus, string> = {
  running: "bg-emerald-500/10 text-emerald-600 ring-emerald-500/20",
  restarting: "bg-amber-500/10 text-amber-600 ring-amber-500/20",
  exited: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] ring-[hsl(var(--border))]",
}

const SESSION_STATUS_LABELS: Record<SessionInfo["status"], string> = {
  created: "已创建",
  running: "开发中",
  completed: "已完成",
  failed: "有异常",
  interrupted: "已暂停",
  waiting_for_input: "等待补充",
}

function formatDateTime(value: string | number | null | undefined) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return "-"
    const millis = value > 10_000_000_000 ? value : value * 1000
    return DATE_TIME_FORMATTER.format(new Date(millis))
  }
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  return DATE_TIME_FORMATTER.format(date)
}

function resolveAppUrl(url: string): string {
  return url.replace("{HOST}", window.location.hostname || "localhost")
}

function sessionTitle(session: SessionInfo) {
  return session.intent?.trim() || "未命名项目"
}

export function VibeCodingPage() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [projectRequirement, setProjectRequirement] = useState("")
  const [query, setQuery] = useState("")

  const sessionsQuery = useQuery({
    queryKey: ["vibe-coding-v2", "sessions"],
    queryFn: () => sessionsApi.listSessions(),
  })

  const publishedAppsQuery = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
  })

  const createMutation = useMutation({
    mutationFn: async (requirement: string) => {
      const trimmedRequirement = requirement.trim()
      const result = await sessionsApi.createSessionWithRequest({
        intent: trimmedRequirement || "新建项目需求",
        solution_id: VIBE_CODING_V2_SOLUTION_ID,
        model: null,
      })
      return { ...result, requirement: trimmedRequirement }
    },
    onSuccess: async (result) => {
      const now = new Date().toISOString()
      const intent = result.requirement || "新建项目需求"
      useSessionStore.getState().registerCreatedSession(
        {
          id: result.session_id,
          intent,
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: VIBE_CODING_V2_SOLUTION_ID,
        },
        "executing",
      )
      useSessionStore.getState().setMode(result.session_id, "executing")
      setProjectRequirement("")
      await queryClient.invalidateQueries({ queryKey: ["vibe-coding-v2", "sessions"] })
      const message = buildMessageContent(intent, [])
      sessionStorage.setItem(`${INITIAL_MESSAGE_SENT_KEY_PREFIX}${result.session_id}`, "true")
      getSocket().send(result.session_id, message, "executing")
      navigate(`/sol/${VIBE_CODING_V2_SOLUTION_ID}/sess/${result.session_id}`)
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "创建失败")
    },
  })

  const unpublishMutation = useMutation({
    mutationFn: ({ sessionId, appName }: { sessionId: string; appName?: string }) =>
      publishedAppsApi.unpublishApp(sessionId, appName),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["published-apps"] })
      toast.success("应用已下线")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "下线失败")
    },
  })

  const sessions = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const items = (sessionsQuery.data ?? [])
      .filter((session) => session.solution_id === VIBE_CODING_V2_SOLUTION_ID)
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    if (!keyword) return items
    return items.filter((session) => sessionTitle(session).toLowerCase().includes(keyword))
  }, [query, sessionsQuery.data])

  const publishedApps = useMemo(
    () => [...(publishedAppsQuery.data ?? [])].sort((a, b) => b.created_at - a.created_at),
    [publishedAppsQuery.data],
  )

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-8 px-6 py-8">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-[hsl(var(--border))] pb-5">
          <div>
            <h1 className="text-2xl font-semibold">软件工厂</h1>
            <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
              统一管理新建项目、历史项目和已上线项目。
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void sessionsQuery.refetch()
              void publishedAppsQuery.refetch()
            }}
            disabled={sessionsQuery.isFetching || publishedAppsQuery.isFetching}
            className="inline-flex items-center gap-2 rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm hover:bg-[hsl(var(--accent))] disabled:opacity-60"
          >
            {sessionsQuery.isFetching || publishedAppsQuery.isFetching ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <RefreshCw size={16} />
            )}
            刷新
          </button>
        </header>

        <section className="grid gap-4 lg:grid-cols-[minmax(280px,0.85fr)_minmax(0,1.15fr)]">
          <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]">
                <Plus size={20} />
              </div>
              <div>
                <h2 className="text-base font-semibold">新建</h2>
                <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
                  创建后直接进入应用开发工作区。
                </p>
              </div>
            </div>
            <div className="mt-5 flex flex-col gap-3 sm:flex-row lg:flex-col xl:flex-row">
              <input
                value={projectRequirement}
                onChange={(event) => setProjectRequirement(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !createMutation.isPending) {
                    createMutation.mutate(projectRequirement)
                  }
                }}
                placeholder="项目需求，例如：为民宿前台生成住宿登记系统"
                className="min-h-10 min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
              />
              <button
                type="button"
                onClick={() => createMutation.mutate(projectRequirement)}
                disabled={createMutation.isPending}
                className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-md bg-[hsl(var(--primary))] px-4 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-60"
              >
                {createMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                新建
              </button>
            </div>
          </div>

          <PublishedAppsPanel
            apps={publishedApps}
            isLoading={publishedAppsQuery.isPending}
            isError={publishedAppsQuery.isError}
            unpublishingSessionId={
              unpublishMutation.isPending ? unpublishMutation.variables?.sessionId : undefined
            }
            onOpenAll={() => navigate("/apps")}
            onUnpublish={(sessionId, appName) =>
              unpublishMutation.mutate({ sessionId, appName })
            }
          />
        </section>

        <section className="min-h-[28rem] rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-5 py-4">
            <div>
              <h2 className="text-base font-semibold">历史项目列表</h2>
              <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
                继续开发之前创建的项目。
              </p>
            </div>
            <label className="flex h-10 w-full items-center gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-sm text-[hsl(var(--muted-foreground))] focus-within:ring-2 focus-within:ring-[hsl(var(--ring))] sm:w-72">
              <Search size={15} />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索项目"
                className="min-w-0 flex-1 bg-transparent text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
            </label>
          </div>
          <SessionList
            sessions={sessions}
            isLoading={sessionsQuery.isPending}
            isError={sessionsQuery.isError}
            onOpen={(sessionId) => navigate(`/sol/${VIBE_CODING_V2_SOLUTION_ID}/sess/${sessionId}`)}
          />
        </section>
      </div>
    </div>
  )
}

function PublishedAppsPanel({
  apps,
  isLoading,
  isError,
  unpublishingSessionId,
  onOpenAll,
  onUnpublish,
}: {
  apps: PublishedApp[]
  isLoading: boolean
  isError: boolean
  unpublishingSessionId?: string
  onOpenAll: () => void
  onUnpublish: (sessionId: string, appName?: string) => void
}) {
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">已经上线的项目</h2>
          <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
            查看访问地址，也可以下线不再使用的应用。
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenAll}
          className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm hover:bg-[hsl(var(--accent))]"
        >
          管理全部
          <ArrowRight size={14} />
        </button>
      </div>
      <PublishedAppsPreview
        apps={apps}
        isLoading={isLoading}
        isError={isError}
        unpublishingSessionId={unpublishingSessionId}
        onUnpublish={onUnpublish}
      />
    </div>
  )
}

function SessionList({
  sessions,
  isLoading,
  isError,
  onOpen,
}: {
  sessions: SessionInfo[]
  isLoading: boolean
  isError: boolean
  onOpen: (sessionId: string) => void
}) {
  if (isLoading) return <PanelLoading label="项目加载中" />
  if (isError) return <PanelEmpty icon={<Rocket size={28} />} title="项目列表加载失败" />
  if (sessions.length === 0) return <PanelEmpty icon={<Rocket size={28} />} title="暂无历史项目" />

  return (
    <div className="divide-y divide-[hsl(var(--border))]">
      {sessions.map((session) => (
        <button
          key={session.id}
          type="button"
          onClick={() => onOpen(session.id)}
          className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left hover:bg-[hsl(var(--accent))]"
        >
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">{sessionTitle(session)}</div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[hsl(var(--muted-foreground))]">
              <span>最近更新：{formatDateTime(session.updated_at)}</span>
              <span>状态：{SESSION_STATUS_LABELS[session.status]}</span>
            </div>
          </div>
          <ArrowRight size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        </button>
      ))}
    </div>
  )
}

function PublishedAppsPreview({
  apps,
  isLoading,
  isError,
  unpublishingSessionId,
  onUnpublish,
}: {
  apps: PublishedApp[]
  isLoading: boolean
  isError: boolean
  unpublishingSessionId?: string
  onUnpublish: (sessionId: string, appName?: string) => void
}) {
  if (isLoading) return <PanelLoading label="应用加载中" compact />
  if (isError) return <PanelEmpty icon={<Rocket size={24} />} title="应用列表加载失败" compact />
  if (apps.length === 0) return <PanelEmpty icon={<Rocket size={24} />} title="暂无已上线项目" compact />

  return (
    <div className="mt-4 grid gap-2">
      {apps.slice(0, 3).map((app) => {
        const url = resolveAppUrl(app.url)
        const disabledLink = app.status !== "running"
        const isUnpublishing = unpublishingSessionId === app.session_id

        return (
          <div
            key={app.session_id}
            className="flex items-center justify-between gap-3 rounded-md border border-[hsl(var(--border))] px-3 py-3"
          >
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-medium">{app.name || "未命名应用"}</span>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${APP_STATUS_CLASS[app.status]}`}
                >
                  {APP_STATUS_LABELS[app.status]}
                </span>
              </div>
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                aria-disabled={disabledLink}
                className={`mt-1 inline-flex max-w-full items-center gap-1 text-xs ${
                  disabledLink
                    ? "pointer-events-none text-[hsl(var(--muted-foreground))]"
                    : "text-[hsl(var(--primary))] hover:underline"
                }`}
              >
                <span className="truncate">{url}</span>
                <ExternalLink size={12} className="shrink-0" />
              </a>
            </div>
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`确认下线「${app.name || "未命名应用"}」？`)) {
                  onUnpublish(app.session_id, app.name)
                }
              }}
              disabled={isUnpublishing}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive))]/10 disabled:opacity-60"
              aria-label="下线应用"
              title="下线应用"
            >
              {isUnpublishing ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
            </button>
          </div>
        )
      })}
    </div>
  )
}

function PanelLoading({ label, compact = false }: { label: string; compact?: boolean }) {
  return (
    <div
      className={`flex items-center justify-center text-sm text-[hsl(var(--muted-foreground))] ${
        compact ? "mt-4 min-h-32" : "min-h-80"
      }`}
    >
      <Loader2 size={16} className="mr-2 animate-spin" />
      {label}
    </div>
  )
}

function PanelEmpty({
  icon,
  title,
  compact = false,
}: {
  icon: ReactNode
  title: string
  compact?: boolean
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center text-[hsl(var(--muted-foreground))] ${
        compact ? "mt-4 min-h-32" : "min-h-80"
      }`}
    >
      {icon}
      <div className="mt-3 text-sm font-medium">{title}</div>
    </div>
  )
}

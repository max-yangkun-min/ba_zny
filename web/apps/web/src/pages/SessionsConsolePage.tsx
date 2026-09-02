import { listConsoleSessions, listConsoleUsers, stopConsoleSession, type ConsoleRunState } from "@/agent/api/sessions"
import { useAuthStore } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Ban, CheckCircle2, Clock3, Loader2, RefreshCw, Server, Square, WifiOff } from "lucide-react"
import { useMemo, useState } from "react"
import { useLocation } from "wouter"

type Filter = ConsoleRunState | "all"

const STATE_LABELS: Record<Filter, string> = {
  all: "全部会话",
  live: "运行中",
  stale: "已失联",
  interrupted: "已中断",
  waiting: "等待输入",
  completed: "已完成",
  failed: "失败",
}

const STATE_STYLES: Record<ConsoleRunState, string> = {
  live: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-[hsl(var(--swf-success)/0.28)]",
  stale: "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))] ring-[hsl(var(--swf-warning)/0.3)]",
  interrupted: "bg-muted text-muted-foreground ring-border",
  waiting: "bg-[hsl(var(--swf-link-soft))] text-[hsl(var(--swf-link-text))] ring-[hsl(var(--swf-link)/0.25)]",
  completed: "bg-violet-500/10 text-violet-700 ring-violet-500/25 dark:text-violet-300",
  failed: "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))] ring-[hsl(var(--swf-danger)/0.3)]",
}

function formatElapsed(seconds?: number) {
  if (seconds == null) return "—"
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  return hours ? `${hours}h ${minutes}m` : `${minutes}m ${secs}s`
}

function formatDate(value: string) {
  return new Date(value).toLocaleString("zh-CN", { hour12: false })
}

function sessionPath(item: { id: string; source: string }) {
  return item.source === "board_task" || item.source === "board_conversation"
    ? `/chat/${item.id}`
    : `/chat/${item.id}`
}

export function SessionsConsolePage() {
  const [filter, setFilter] = useState<Filter>("all")
  const [targetUserId, setTargetUserId] = useState("all")
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(0)
  const [, navigate] = useLocation()
  const pageSize = 20
  const currentUserId = useAuthStore((state) => state.user?.id)
  const isAdmin = useAuthStore((state) => Boolean(state.user?.is_admin))
  const queryClient = useQueryClient()
  const usersQuery = useQuery({
    queryKey: ["session-console-users"],
    queryFn: listConsoleUsers,
    enabled: isAdmin,
    staleTime: 60_000,
  })
  const query = useQuery({
    queryKey: ["session-console", filter, targetUserId, search, page],
    queryFn: () => listConsoleSessions({ limit: pageSize, offset: page * pageSize, q: search, run_state: filter === "all" ? undefined : filter, target_user_id: isAdmin ? targetUserId || "all" : undefined }),
    refetchInterval: 4000,
    refetchIntervalInBackground: false,
  })
  const stop = useMutation({
    mutationFn: stopConsoleSession,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["session-console"] }),
  })
  const totalPages = Math.max(1, Math.ceil((query.data?.total ?? 0) / pageSize))
  const liveCount = useMemo(() => query.data?.items.filter((item) => item.run_state === "live").length ?? 0, [query.data])

  return (
    <main className="min-h-screen bg-background px-5 py-8 text-foreground sm:px-10">
      <div className="mx-auto max-w-6xl">
        <header className="mb-8 flex flex-col gap-5 border-b border-border pb-7 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.22em] text-muted-foreground">
              <Server className="size-4" /> Session control
            </div>
            <h1 className="text-3xl font-semibold tracking-[-0.03em]">会话控制台</h1>
            <p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">不进入聊天页面，也能看见正在运行的 agent-loop，并在系统变慢时快速停止。</p>
          </div>
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            <span className="rounded-full bg-card px-3 py-2 shadow-sm ring-1 ring-border">运行中 <strong className="text-[hsl(var(--swf-success))]">{liveCount}</strong></span>
            <button type="button" className="rounded-full bg-card p-2.5 shadow-sm ring-1 ring-border transition hover:bg-muted" onClick={() => query.refetch()} aria-label="刷新">
              <RefreshCw className={`size-4 ${query.isFetching ? "animate-spin" : ""}`} />
            </button>
          </div>
        </header>

        <section className="overflow-hidden rounded-2xl bg-card shadow-[0_18px_50px_rgba(15,23,42,0.06)] ring-1 ring-border">
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-4">
            <input
              value={search}
              onChange={(event) => { setSearch(event.target.value); setPage(0) }}
              placeholder="搜索标题或 Session ID"
              className="min-w-48 flex-1 rounded-full border-0 bg-muted px-3 py-1.5 text-[11px] text-foreground outline-none placeholder:text-muted-foreground"
            />
            {isAdmin && (
              <select
                value={targetUserId}
                onChange={(event) => setTargetUserId(event.target.value)}
                className="rounded-full border-0 bg-muted px-3 py-1.5 text-xs text-foreground outline-none"
              >
                <option value="all">全部用户</option>
                <option value="">我的会话</option>
                {usersQuery.data?.items.map((user) => (
                  <option key={user.id} value={user.id}>{user.display_name || user.username || user.id}</option>
                ))}
              </select>
            )}
            {(Object.keys(STATE_LABELS) as Filter[]).map((state) => (
              <button type="button" key={state} onClick={() => setFilter(state)} className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${filter === state ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}>
                {STATE_LABELS[state]}
              </button>
            ))}
          </div>
          {query.isError ? (
            <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground"><WifiOff className="size-6 text-[hsl(var(--swf-warning))]" />列表暂时不可用，点击右上角重试。</div>
          ) : query.isPending ? (
            <div className="flex min-h-48 items-center justify-center"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
          ) : query.data?.items.length === 0 ? (
            <div className="flex min-h-48 flex-col items-center justify-center gap-2 px-6 text-center"><CheckCircle2 className="size-7 text-[hsl(var(--swf-success))]" /><p className="font-medium">没有符合条件的会话</p><p className="text-sm text-muted-foreground">运行中的会话会自动出现在这里。</p></div>
          ) : (
            <div className="divide-y divide-border">
              {query.data?.items.map((item) => (
                <div key={item.id} className="group grid gap-4 px-5 py-5 transition hover:bg-muted/60 sm:grid-cols-[minmax(0,1fr)_130px_150px_110px] sm:items-center">
                  <div className="min-w-0"><div className="truncate font-medium text-foreground">{item.intent || "未命名会话"}</div><div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">{item.id}</div><div className="mt-1 text-xs text-muted-foreground">启动：{formatDate(item.created_at)}</div></div>
                  <div className="min-w-0 text-xs text-secondary-foreground"><div className="mb-1 text-[10px] text-muted-foreground sm:hidden">用户</div><div className="truncate">{item.display_name || item.username || "未知用户"}</div>{item.user_id && <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">{item.user_id}</div>}</div>
                  <div className="flex items-center gap-2 text-sm text-muted-foreground"><span className={`inline-flex shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium leading-5 ring-1 ${STATE_STYLES[item.run_state]}`}>{STATE_LABELS[item.run_state]}</span><Clock3 className="size-3.5" /><span>{item.run_state === "live" ? formatElapsed(item.elapsed_seconds) : formatElapsed((Date.now() - new Date(item.created_at).getTime()) / 1000)}</span></div>
                  <div className="flex shrink-0 justify-end gap-1 whitespace-nowrap">{(!isAdmin || item.user_id === currentUserId) && <button type="button" onClick={() => navigate(sessionPath(item))} className="rounded-lg px-3 py-2 text-xs font-medium text-secondary-foreground transition hover:bg-muted">进入</button>}<button type="button" disabled={item.run_state !== "live" || stop.isPending} onClick={() => stop.mutate(item.id)} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-[hsl(var(--swf-danger))] opacity-70 transition hover:bg-[hsl(var(--swf-danger-soft))] hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"><Square className="size-3.5 fill-current" />停止</button></div>
                </div>
              ))}
            </div>
          )}
          <div className="hidden border-b border-border px-5 py-2 text-[11px] text-muted-foreground sm:grid sm:grid-cols-[minmax(0,1fr)_130px_150px_110px] sm:gap-4">
            <span>会话</span><span>用户</span><span>状态 / 运行时长</span><span>操作</span>
          </div>
          <div className="flex items-center justify-between border-t border-border px-5 py-3 text-xs text-muted-foreground">
            <span>共 {query.data?.total ?? 0} 条 · 第 {page + 1} / {totalPages} 页</span>
            <div className="flex gap-2"><button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)} className="rounded-md border border-border px-3 py-1.5 disabled:opacity-40">上一页</button><button type="button" disabled={page + 1 >= totalPages} onClick={() => setPage((value) => value + 1)} className="rounded-md border border-border px-3 py-1.5 disabled:opacity-40">下一页</button></div>
          </div>
        </section>
        <p className="mt-4 flex items-center gap-2 text-xs text-muted-foreground"><Ban className="size-3.5" />页面只做轻量 REST 轮询，不建立聊天消息流连接。</p>
      </div>
    </main>
  )
}

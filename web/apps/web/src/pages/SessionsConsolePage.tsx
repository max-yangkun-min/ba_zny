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
  live: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  stale: "bg-amber-50 text-amber-700 ring-amber-200",
  interrupted: "bg-slate-100 text-slate-600 ring-slate-200",
  waiting: "bg-blue-50 text-blue-700 ring-blue-200",
  completed: "bg-violet-50 text-violet-700 ring-violet-200",
  failed: "bg-rose-50 text-rose-700 ring-rose-200",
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
    <main className="min-h-screen bg-[#f7f8fa] px-5 py-8 text-slate-900 sm:px-10">
      <div className="mx-auto max-w-6xl">
        <header className="mb-8 flex flex-col gap-5 border-b border-slate-200 pb-7 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.22em] text-slate-400">
              <Server className="size-4" /> Session control
            </div>
            <h1 className="text-3xl font-semibold tracking-[-0.03em]">会话控制台</h1>
            <p className="mt-2 max-w-xl text-sm leading-6 text-slate-500">不进入聊天页面，也能看见正在运行的 agent-loop，并在系统变慢时快速停止。</p>
          </div>
          <div className="flex items-center gap-3 text-sm text-slate-500">
            <span className="rounded-full bg-white px-3 py-2 shadow-sm ring-1 ring-slate-200">运行中 <strong className="text-emerald-600">{liveCount}</strong></span>
            <button type="button" className="rounded-full bg-white p-2.5 shadow-sm ring-1 ring-slate-200 transition hover:bg-slate-50" onClick={() => query.refetch()} aria-label="刷新">
              <RefreshCw className={`size-4 ${query.isFetching ? "animate-spin" : ""}`} />
            </button>
          </div>
        </header>

        <section className="overflow-hidden rounded-2xl bg-white shadow-[0_18px_50px_rgba(15,23,42,0.06)] ring-1 ring-slate-200/80">
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-5 py-4">
            <input
              value={search}
              onChange={(event) => { setSearch(event.target.value); setPage(0) }}
              placeholder="搜索标题或 Session ID"
              className="min-w-48 flex-1 rounded-full border-0 bg-slate-100 px-3 py-1.5 text-[11px] text-slate-700 outline-none placeholder:text-slate-400"
            />
            {isAdmin && (
              <select
                value={targetUserId}
                onChange={(event) => setTargetUserId(event.target.value)}
                className="rounded-full border-0 bg-slate-100 px-3 py-1.5 text-xs text-slate-600 outline-none"
              >
                <option value="all">全部用户</option>
                <option value="">我的会话</option>
                {usersQuery.data?.items.map((user) => (
                  <option key={user.id} value={user.id}>{user.display_name || user.username || user.id}</option>
                ))}
              </select>
            )}
            {(Object.keys(STATE_LABELS) as Filter[]).map((state) => (
              <button type="button" key={state} onClick={() => setFilter(state)} className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${filter === state ? "bg-slate-900 text-white" : "text-slate-500 hover:bg-slate-100"}`}>
                {STATE_LABELS[state]}
              </button>
            ))}
          </div>
          {query.isError ? (
            <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-slate-500"><WifiOff className="size-6 text-amber-500" />列表暂时不可用，点击右上角重试。</div>
          ) : query.isPending ? (
            <div className="flex min-h-48 items-center justify-center"><Loader2 className="size-6 animate-spin text-slate-400" /></div>
          ) : query.data?.items.length === 0 ? (
            <div className="flex min-h-48 flex-col items-center justify-center gap-2 px-6 text-center"><CheckCircle2 className="size-7 text-emerald-500" /><p className="font-medium">没有符合条件的会话</p><p className="text-sm text-slate-400">运行中的会话会自动出现在这里。</p></div>
          ) : (
            <div className="divide-y divide-slate-100">
              {query.data?.items.map((item) => (
                <div key={item.id} className="group grid gap-4 px-5 py-5 transition hover:bg-slate-50/80 sm:grid-cols-[minmax(0,1fr)_130px_150px_110px] sm:items-center">
                  <div className="min-w-0"><div className="truncate font-medium text-slate-800">{item.intent || "未命名会话"}</div><div className="mt-1 truncate font-mono text-[11px] text-slate-400">{item.id}</div><div className="mt-1 text-xs text-slate-400">启动：{formatDate(item.created_at)}</div></div>
                  <div className="min-w-0 text-xs text-slate-600"><div className="mb-1 text-[10px] text-slate-400 sm:hidden">用户</div><div className="truncate">{item.display_name || item.username || "未知用户"}</div>{item.user_id && <div className="mt-1 truncate font-mono text-[10px] text-slate-400">{item.user_id}</div>}</div>
                  <div className="flex items-center gap-2 text-sm text-slate-500"><span className={`inline-flex shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium leading-5 ring-1 ${STATE_STYLES[item.run_state]}`}>{STATE_LABELS[item.run_state]}</span><Clock3 className="size-3.5" /><span>{item.run_state === "live" ? formatElapsed(item.elapsed_seconds) : formatElapsed((Date.now() - new Date(item.created_at).getTime()) / 1000)}</span></div>
                  <div className="flex shrink-0 justify-end gap-1 whitespace-nowrap">{(!isAdmin || item.user_id === currentUserId) && <button type="button" onClick={() => navigate(sessionPath(item))} className="rounded-lg px-3 py-2 text-xs font-medium text-slate-600 transition hover:bg-slate-100">进入</button>}<button type="button" disabled={item.run_state !== "live" || stop.isPending} onClick={() => stop.mutate(item.id)} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-rose-600 opacity-70 transition hover:bg-rose-50 hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"><Square className="size-3.5 fill-current" />停止</button></div>
                </div>
              ))}
            </div>
          )}
          <div className="hidden border-b border-slate-100 px-5 py-2 text-[11px] text-slate-400 sm:grid sm:grid-cols-[minmax(0,1fr)_130px_150px_110px] sm:gap-4">
            <span>会话</span><span>用户</span><span>状态 / 运行时长</span><span>操作</span>
          </div>
          <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-xs text-slate-500">
            <span>共 {query.data?.total ?? 0} 条 · 第 {page + 1} / {totalPages} 页</span>
            <div className="flex gap-2"><button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)} className="rounded-md border border-slate-200 px-3 py-1.5 disabled:opacity-40">上一页</button><button type="button" disabled={page + 1 >= totalPages} onClick={() => setPage((value) => value + 1)} className="rounded-md border border-slate-200 px-3 py-1.5 disabled:opacity-40">下一页</button></div>
          </div>
        </section>
        <p className="mt-4 flex items-center gap-2 text-xs text-slate-400"><Ban className="size-3.5" />页面只做轻量 REST 轮询，不建立聊天消息流连接。</p>
      </div>
    </main>
  )
}

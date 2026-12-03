import { apiFetch } from "@/agent/api/client"
import { Button } from "@blade-hq/ui/components/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Play, RefreshCw, Trash2, XCircle } from "lucide-react"
import { useState } from "react"

interface QueueSessionItem {
  session_id: string
  session_status: string
  pending_count: number
  oldest_at: string
  newest_at: string
  paused: boolean
  pause_reason: string
  session_updated_at: string
}

interface FinalizationRetryItem {
  session_id: string
  run_id: string
  task: string
  attempts: number
  next_attempt_at: string
  error_category: string
}

interface RuntimeOpsOverview {
  total_pending_messages: number
  paused_queues: number
  stuck_sessions: number
  finalization_retries: number
  sessions: QueueSessionItem[]
  retries: FinalizationRetryItem[]
}

export function RuntimeOpsPanel() {
  const queryClient = useQueryClient()
  const [notice, setNotice] = useState("")
  const [confirmClearAll, setConfirmClearAll] = useState(false)

  const overview = useQuery<RuntimeOpsOverview>({
    queryKey: ["admin", "runtime-ops", "overview"],
    queryFn: () => apiFetch<RuntimeOpsOverview>("/api/admin/runtime-ops/overview"),
  })

  const refresh = () => {
    setNotice("")
    void queryClient.invalidateQueries({ queryKey: ["admin", "runtime-ops", "overview"] })
  }

  const clearQueues = useMutation({
    mutationFn: (sessionId?: string) =>
      apiFetch<{ ok: boolean; cancelled_messages: number }>("/api/admin/runtime-ops/queues/clear", {
        method: "POST",
        body: JSON.stringify(sessionId ? { session_id: sessionId } : {}),
      }),
    onSuccess: (res, sessionId) => {
      setConfirmClearAll(false)
      setNotice(sessionId
        ? `已清空会话 ${sessionId} 的 ${res.cancelled_messages} 条待执行消息`
        : `已全局清空 ${res.cancelled_messages} 条待执行消息`)
      void queryClient.invalidateQueries({ queryKey: ["admin", "runtime-ops", "overview"] })
    },
    onError: (err: Error) => setNotice(`清空失败：${err.message}`),
  })

  const resumeQueue = useMutation({
    mutationFn: (sessionId: string) =>
      apiFetch<{ ok: boolean; updated: number }>("/api/admin/runtime-ops/queues/resume", {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId }),
      }),
    onSuccess: (_res, sessionId) => {
      setNotice(`已恢复会话 ${sessionId} 的消息队列`)
      void queryClient.invalidateQueries({ queryKey: ["admin", "runtime-ops", "overview"] })
    },
    onError: (err: Error) => setNotice(`恢复失败：${err.message}`),
  })

  const killSession = useMutation({
    mutationFn: (sessionId: string) =>
      apiFetch<{ ok: boolean; cancelled_messages: number }>("/api/admin/runtime-ops/sessions/kill", {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId }),
      }),
    onSuccess: (res, sessionId) => {
      setNotice(`已强行终止会话 ${sessionId}（取消 ${res.cancelled_messages} 条队列消息并清理 runner 状态）`)
      void queryClient.invalidateQueries({ queryKey: ["admin", "runtime-ops", "overview"] })
    },
    onError: (err: Error) => setNotice(`终止失败：${err.message}`),
  })

  const data = overview.data

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">运行运维（队列积压与异常会话处置）</h2>
          <p className="text-sm text-muted-foreground">
            查看 PG 中卡死的待执行消息、已暂停队列与终态收尾重试，支持一键恢复、清空或强行终止异常会话。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={overview.isFetching} onClick={refresh}>
            <RefreshCw size={14} className="mr-1.5" />刷新
          </Button>
          {confirmClearAll ? (
            <>
              <Button type="button" variant="destructive" size="sm" disabled={clearQueues.isPending} onClick={() => clearQueues.mutate(undefined)}>
                确认全局清空
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={clearQueues.isPending} onClick={() => setConfirmClearAll(false)}>
                取消
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={clearQueues.isPending || !data?.total_pending_messages}
              onClick={() => setConfirmClearAll(true)}
            >
              <Trash2 size={14} className="mr-1.5" />一键清空全部积压
            </Button>
          )}
        </div>
      </div>

      {notice ? <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">{notice}</div> : null}
      {overview.error ? <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{(overview.error as Error).message}</div> : null}

      {data ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">待执行消息总数</div>
            <div className="mt-1 text-2xl font-semibold">{data.total_pending_messages}</div>
          </div>
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">积压会话数</div>
            <div className="mt-1 text-2xl font-semibold">{data.stuck_sessions}</div>
          </div>
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">已暂停队列数</div>
            <div className="mt-1 text-2xl font-semibold">{data.paused_queues}</div>
          </div>
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">终态收尾重试</div>
            <div className="mt-1 text-2xl font-semibold">{data.finalization_retries}</div>
          </div>
        </div>
      ) : null}

      <div className="rounded-lg border border-border bg-card">
        <div className="border-b border-border px-4 py-3 text-sm font-medium">队列积压与异常会话</div>
        {overview.isPending ? (
          <div className="p-4 text-sm text-muted-foreground">正在加载运行状态…</div>
        ) : !data?.sessions.length ? (
          <div className="p-4 text-sm text-muted-foreground">当前没有积压的待执行消息。</div>
        ) : (
          <div className="divide-y divide-border">
            {data.sessions.map((item) => (
              <div key={item.session_id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <code className="font-mono font-medium">{item.session_id}</code>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-xs">会话: {item.session_status || "unknown"}</span>
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-600 dark:text-amber-400">
                      待执行 {item.pending_count} 条
                    </span>
                    {item.paused ? (
                      <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-xs text-destructive">
                        已暂停{item.pause_reason ? ` (${item.pause_reason})` : ""}
                      </span>
                    ) : null}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    最早入队：{item.oldest_at || "-"} · 最新入队：{item.newest_at || "-"}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {item.paused ? (
                    <Button type="button" variant="outline" size="sm" disabled={resumeQueue.isPending} onClick={() => resumeQueue.mutate(item.session_id)}>
                      <Play size={13} className="mr-1" />恢复队列
                    </Button>
                  ) : null}
                  <Button type="button" variant="outline" size="sm" disabled={clearQueues.isPending} onClick={() => clearQueues.mutate(item.session_id)}>
                    <Trash2 size={13} className="mr-1" />清空队列
                  </Button>
                  <Button type="button" variant="destructive" size="sm" disabled={killSession.isPending} onClick={() => killSession.mutate(item.session_id)}>
                    <XCircle size={13} className="mr-1" />强行终止
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {data && data.retries.length > 0 ? (
        <div className="rounded-lg border border-border bg-card">
          <div className="border-b border-border px-4 py-3 text-sm font-medium">终态收尾重试列表（session_finalization_retry）</div>
          <div className="divide-y divide-border">
            {data.retries.map((r) => (
              <div key={`${r.session_id}-${r.run_id}-${r.task}`} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                <div>
                  <code className="font-mono">{r.session_id}</code>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {r.task || "finalization"} · 重试 {r.attempts} 次{r.error_category ? ` · ${r.error_category}` : ""}
                  </span>
                </div>
                <Button type="button" variant="destructive" size="sm" disabled={killSession.isPending} onClick={() => killSession.mutate(r.session_id)}>
                  强制清理
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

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
  redis_available?: boolean
  redis_stream_len?: number
  redis_pending_count?: number
  active_leases?: number
  expired_leases?: number
  memory_index_pending?: number
  sessions: QueueSessionItem[]
  retries: FinalizationRetryItem[]
}

export function RuntimeOpsPanel() {
  const queryClient = useQueryClient()
  const [notice, setNotice] = useState("")
  const [confirmClearAll, setConfirmClearAll] = useState(false)
  const [confirmClearRetries, setConfirmClearRetries] = useState(false)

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

  const clearRetries = useMutation({
    mutationFn: (target?: { session_id: string; run_id: string; task: string }) =>
      apiFetch<{ ok: boolean; deleted_retries: number }>("/api/admin/runtime-ops/retries/clear", {
        method: "POST",
        body: JSON.stringify(target ?? {}),
      }),
    onSuccess: (res, target) => {
      setConfirmClearRetries(false)
      setNotice(target
        ? `已清理会话 ${target.session_id} 的 ${target.task || "finalization"} 收尾重试记录`
        : `已清空全部 ${res.deleted_retries} 条终态收尾重试记录`)
      void queryClient.invalidateQueries({ queryKey: ["admin", "runtime-ops", "overview"] })
    },
    onError: (err: Error) => setNotice(`清理收尾重试失败：${err.message}`),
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

      <details className="rounded-lg border border-border bg-muted/20 px-4 py-3 text-sm" open>
        <summary className="cursor-pointer font-medium">面板说明：各项列表代表什么、什么时候处理</summary>
        <div className="mt-2.5 space-y-2 text-xs leading-relaxed text-muted-foreground">
          <p>
            <strong className="text-foreground">1. 队列积压与异常会话：</strong>
            用户发送的消息会先进入待执行队列，再由执行器逐条认领运行。当上一轮对话长时间未结束、队列被自动暂停（如上游模型或沙盒异常），或执行器异常退出导致消息一直停在排队状态时，会话会出现在这里。
            <span className="ml-1">常用操作：<strong>恢复</strong>（解除暂停继续执行）、<strong>清空</strong>（取消尚未开始的排队消息）、<strong>强行终止</strong>（取消排队并强制释放执行占用，用于彻底卡死的会话）。</span>
          </p>
          <p>
            <strong className="text-foreground">2. 终态收尾重试列表：</strong>
            每轮对话执行结束后，系统会异步完成收尾工作（如写入历史记录、更新检索索引、清理临时资源等）。若因网络或数据库瞬时抖动失败，任务会进入此列表并自动按退避间隔重试；如重试次数持续上升或长期堆积，通常说明下游依赖异常，需要排查对应服务。
          </p>
          <p>
            <strong className="text-foreground">3. Redis 队列、活跃租约与记忆索引：</strong>
            Redis 待执行流反映待认领/未确认的运行任务积压（若持续增长通常是执行器离线或负载打满）；活跃执行租约显示当前正在运行的会话数及疑似心跳超时的僵死租约；记忆索引积压显示待写入长期记忆的异步任务数。
          </p>
        </div>
      </details>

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
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">Redis 待执行流 / 未确认</div>
            <div className="mt-1 text-2xl font-semibold">
              {data.redis_available ? `${data.redis_stream_len ?? 0} / ${data.redis_pending_count ?? 0}` : "—"}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">活跃执行租约（超时）</div>
            <div className="mt-1 text-2xl font-semibold">
              {data.active_leases ?? 0}
              <span className="ml-1 text-sm font-normal text-muted-foreground">({data.expired_leases ?? 0})</span>
            </div>
          </div>
          <div className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">记忆索引积压</div>
            <div className="mt-1 text-2xl font-semibold">{data.memory_index_pending ?? 0}</div>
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 text-sm font-medium">
            <span>终态收尾重试列表（session_finalization_retry）</span>
            <div className="flex items-center gap-2">
              {confirmClearRetries ? (
                <>
                  <Button type="button" variant="destructive" size="sm" disabled={clearRetries.isPending} onClick={() => clearRetries.mutate(undefined)}>
                    确认清空全部重试
                  </Button>
                  <Button type="button" variant="outline" size="sm" disabled={clearRetries.isPending} onClick={() => setConfirmClearRetries(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button type="button" variant="outline" size="sm" disabled={clearRetries.isPending} onClick={() => setConfirmClearRetries(true)}>
                  <Trash2 size={13} className="mr-1" />清空全部重试
                </Button>
              )}
            </div>
          </div>
          <div className="divide-y divide-border">
            {data.retries.map((r) => (
              <div key={`${r.session_id}-${r.run_id}-${r.task}`} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                <div>
                  <code className="font-mono">{r.session_id}</code>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {r.task || "finalization"} · 重试 {r.attempts} 次{r.error_category ? ` · ${r.error_category}` : ""}
                  </span>
                </div>
                <Button type="button" variant="outline" size="sm" disabled={clearRetries.isPending} onClick={() => clearRetries.mutate({ session_id: r.session_id, run_id: r.run_id, task: r.task })}>
                  <Trash2 size={13} className="mr-1" />清理重试
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

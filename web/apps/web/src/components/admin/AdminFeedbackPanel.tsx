import { apiFetch } from "@/agent/api/client"
import { FeedbackThreadView } from "@/pages/FeedbackPage"
import { Button } from "@blade-hq/ui/components/button"
import { Input } from "@blade-hq/ui/components/input"
import { Switch } from "@blade-hq/ui/composites/switch"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Loader2, Plus, Trash2, Webhook } from "lucide-react"
import { useState } from "react"

/** 运营中心的「用户反馈」：看全部反馈、回复，以及配置推送到 PA 的地址。 */

interface AdminThread {
  id: string
  user_id: string
  user_name: string
  title: string
  status: "open" | "closed"
  message_count: number
  unread_for_admin: number
  created_at: string
  last_message_at: string
}

interface AdminThreadList {
  items: AdminThread[]
  unread: number
}

interface WebhookItem {
  id: string
  label: string
  url: string
  enabled: boolean
  created_at: string
  updated_at: string
  last_sent_at: string | null
  last_error: string | null
}

const WEBHOOKS_QUERY = ["admin", "feedback", "webhooks"] as const

function threadFromUrl(): string | null {
  if (typeof window === "undefined") return null
  return new URLSearchParams(window.location.search).get("thread")
}

/** 打开/关闭某条反馈时同步地址栏，刷新后仍停在这条上。 */
function syncThreadUrl(threadId: string | null) {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  url.searchParams.set("tab", "feedback")
  if (threadId) url.searchParams.set("thread", threadId)
  else url.searchParams.delete("thread")
  window.history.replaceState(window.history.state, "", url)
}

export function AdminFeedbackPanel() {
  // 通知里的链接是 /admin?tab=feedback&thread=<id>，直接落到这条反馈上。
  const [openId, setOpenId] = useState<string | null>(() => threadFromUrl())
  if (openId) {
    return (
      <FeedbackThreadView
        admin
        threadId={openId}
        onBack={() => {
          setOpenId(null)
          syncThreadUrl(null)
        }}
      />
    )
  }
  return (
    <div className="mx-auto max-w-4xl space-y-8 p-4 sm:p-6">
      <ThreadList onOpen={setOpenId} />
      <WebhookSettings />
    </div>
  )
}

function ThreadList({ onOpen }: { onOpen: (id: string) => void }) {
  const [status, setStatus] = useState<"" | "open" | "closed">("")
  const query = useQuery({
    queryKey: ["admin", "feedback", "threads", status],
    queryFn: () =>
      apiFetch<AdminThreadList>(`/api/admin/feedback${status ? `?status=${status}` : ""}`),
  })
  const items = query.data?.items ?? []

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">用户反馈</h2>
          <p className="mt-1 text-sm text-muted-foreground">所有用户提交的问题，点开可以直接回复。</p>
        </div>
        <div className="flex gap-1" role="tablist" aria-label="按状态筛选">
          {(
            [
              ["", "全部"],
              ["open", "处理中"],
              ["closed", "已关闭"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value || "all"}
              type="button"
              role="tab"
              aria-selected={status === value}
              size="sm"
              variant={status === value ? "secondary" : "ghost"}
              onClick={() => setStatus(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {query.isPending ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 size={15} className="animate-spin" aria-hidden="true" />
          加载中…
        </p>
      ) : query.isError ? (
        <p role="alert" className="text-sm">
          读取失败：{query.error.message}
        </p>
      ) : items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          还没有反馈。
        </p>
      ) : (
        <ul className="divide-y rounded-lg border border-border">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => onOpen(item.id)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{item.title}</span>
                    {item.unread_for_admin > 0 ? (
                      <span className="shrink-0 rounded-full bg-[hsl(var(--destructive))] px-1.5 py-0.5 text-[10px] font-medium leading-none text-white">
                        {item.unread_for_admin}
                      </span>
                    ) : null}
                    {item.status === "closed" ? (
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                        已关闭
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {item.user_name || item.user_id} · {item.message_count} 条 · 最近{" "}
                    {new Date(item.last_message_at).toLocaleString("zh-CN", { hour12: false })}
                  </span>
                </span>
                <ChevronRight size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function WebhookSettings() {
  const client = useQueryClient()
  const [label, setLabel] = useState("")
  const [url, setUrl] = useState("")
  const [error, setError] = useState("")
  const list = useQuery({
    queryKey: WEBHOOKS_QUERY,
    queryFn: () => apiFetch<{ items: WebhookItem[] }>("/api/admin/feedback/webhooks/all"),
  })
  const refresh = () => client.invalidateQueries({ queryKey: WEBHOOKS_QUERY })
  const report = (cause: Error) => setError(cause.message)

  const add = useMutation({
    mutationFn: () =>
      apiFetch<WebhookItem>("/api/admin/feedback/webhooks/all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: label.trim(), url: url.trim() }),
      }),
    onSuccess: () => {
      setLabel("")
      setUrl("")
      setError("")
      void refresh()
    },
    onError: report,
  })
  const toggle = useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      apiFetch<WebhookItem>(`/api/admin/feedback/webhooks/${input.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: input.enabled }),
      }),
    onSuccess: () => void refresh(),
    onError: report,
  })
  const remove = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ ok: boolean }>(`/api/admin/feedback/webhooks/${id}`, { method: "DELETE" }),
    onSuccess: () => void refresh(),
    onError: report,
  })

  const busy = add.isPending || toggle.isPending || remove.isPending
  const items = list.data?.items ?? []

  return (
    <section className="space-y-3">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <Webhook size={18} aria-hidden="true" />
          用户反馈推送
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          新增和回复反馈时，会把内容推送到下面这些地址。地址一般是个人助理助手里「推送接口」给出的链接。
        </p>
      </div>

      {items.length ? (
        <ul className="divide-y rounded-lg border border-border">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{item.label || "未命名地址"}</span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">{item.url}</span>
                {item.last_error ? (
                  <span className="mt-0.5 block truncate text-xs text-[hsl(var(--destructive))]">
                    最近一次失败：{item.last_error}
                  </span>
                ) : item.last_sent_at ? (
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    最近发送：{new Date(item.last_sent_at).toLocaleString("zh-CN", { hour12: false })}
                  </span>
                ) : (
                  <span className="mt-0.5 block text-xs text-muted-foreground">还没有发送过</span>
                )}
              </span>
              <Switch
                checked={item.enabled}
                disabled={busy}
                aria-label={`启用 ${item.label || item.url}`}
                onCheckedChange={(checked) => toggle.mutate({ id: item.id, enabled: checked })}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={`删除 ${item.label || item.url}`}
                onClick={() => remove.mutate(item.id)}
              >
                <Trash2 size={15} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
          还没有配置推送地址。不配置时反馈只保存在本平台。
        </p>
      )}

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (url.trim() && !busy) add.mutate()
        }}
      >
        <label
          htmlFor="feedback-webhook-label"
          className="flex min-w-[8rem] flex-1 flex-col gap-1 text-xs text-muted-foreground"
        >
          名称
          <Input
            id="feedback-webhook-label"
            value={label}
            maxLength={80}
            disabled={busy}
            placeholder="例如：客服助理"
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <label
          htmlFor="feedback-webhook-url"
          className="flex min-w-[16rem] flex-[2] flex-col gap-1 text-xs text-muted-foreground"
        >
          推送地址
          <Input
            id="feedback-webhook-url"
            value={url}
            inputMode="url"
            disabled={busy}
            placeholder="https://…/api/push/…"
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <Button type="submit" size="sm" className="gap-1.5" disabled={busy || !url.trim()}>
          {add.isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
          添加
        </Button>
      </form>
      {error ? (
        <p className="text-sm text-[hsl(var(--destructive))]" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}

export default AdminFeedbackPanel

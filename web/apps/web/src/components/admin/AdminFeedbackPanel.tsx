import { apiFetch } from "@/agent/api/client"
import { FeedbackWorkspace } from "@/pages/FeedbackPage"
import { Button } from "@blade-hq/ui/components/button"
import { Input } from "@blade-hq/ui/components/input"
import { Switch } from "@blade-hq/ui/composites/switch"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Plus, Trash2, Webhook } from "lucide-react"
import { useState } from "react"

/** 运营中心的「用户反馈」：看全部反馈、回复，以及配置推送到 PA 的地址。 */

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

export function AdminFeedbackPanel() {
  return (
    <div className="flex h-[calc(100vh-3rem-var(--desktop-titlebar-height))] min-h-0 flex-col gap-3 px-4 py-4 sm:px-6">
      <div className="min-h-0 flex-1">
        {/* 与用户反馈页同一套「左列表 + 右预览 + 分页」布局，只是数据源和身份不同。 */}
        <FeedbackWorkspace admin />
      </div>
      {/* 推送设置默认收起：它是偶发配置，不该挤占列表和预览的空间。 */}
      <details className="shrink-0 rounded-lg border border-border bg-card">
        <summary className="cursor-pointer px-4 py-2 text-sm font-medium">
          推送到个人助手（Webhook）
        </summary>
        <div className="border-t border-border px-4 py-3">
          <WebhookSettings />
        </div>
      </details>
    </div>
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

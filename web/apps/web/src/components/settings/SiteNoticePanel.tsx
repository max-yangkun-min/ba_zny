import {
  getSiteNoticeSettings,
  updateSiteNoticeSettings,
  type SiteNoticeSettings,
} from "@/agent/api/site-notice-config"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Megaphone } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"

const TITLE_LIMIT = 60
const BODY_LIMIT = 500

interface Draft {
  title: string
  body: string
}

function toDraft(settings: SiteNoticeSettings): Draft {
  return { title: settings.title, body: settings.body }
}

export function SiteNoticePanel() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: queryKeys.admin.siteNotice,
    queryFn: getSiteNoticeSettings,
  })
  const [draft, setDraft] = useState<Draft | null>(null)

  useEffect(() => {
    setDraft((current) => (current === null && query.data ? toDraft(query.data) : current))
  }, [query.data])

  // enabled 不由表单维护：面板上"展示"和"停止展示"是两件事，草稿只记内容。
  const saveMutation = useMutation({
    mutationFn: (input: { enabled: boolean } & Draft) => updateSiteNoticeSettings(input),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.admin.siteNotice, data)
      useRuntimeFeaturesStore.getState().setFeatures({ siteNotice: data })
      setDraft(toDraft(data))
      if (data.enabled) {
        toast.success("通知已发布，用户刷新首页后可以看到")
      } else if (!data.title && !data.body) {
        toast.success("内容已清空，通知不再展示")
      } else {
        toast.success("通知已关闭，内容已保留")
      }
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  if (query.isError) {
    return (
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>通知配置暂时无法读取</p>
        <Button
          type="button"
          onClick={() => void query.refetch()}
          className="rounded-md border border-border px-3 py-1 text-foreground"
        >
          重试
        </Button>
      </div>
    )
  }
  if (query.isPending || !draft) {
    return <p className="text-sm text-muted-foreground">加载中…</p>
  }

  const hasContent = Boolean(draft.title.trim() || draft.body.trim())
  const dirty = JSON.stringify(toDraft(query.data)) !== JSON.stringify(draft)
  // 内容改了就当作一条待发布的新通知：先发布再改会得到两个不同的 notice_id，
  // 用户会连续看到两次，所以已展示时改内容走"更新"，由服务端换标识。
  const pendingPublish = hasContent && (!query.data.enabled || dirty)

  const patch = (values: Partial<Draft>) =>
    setDraft((rows) => (rows ? { ...rows, ...values } : rows))

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">通知配置</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          在用户首页顶部显示一条通知。所有用户都能看到；用户点「不再显示」后，这条通知就不再
          出现在自己的首页。改了内容就是一条新通知，之前关过的用户会再看一次。
        </p>
      </div>

      <div className="space-y-3 rounded-lg border border-border p-4">
        <label className="block text-sm">
          <span className="text-foreground">标题</span>
          <input
            value={draft.title}
            onChange={(event) => patch({ title: event.target.value })}
            maxLength={TITLE_LIMIT}
            placeholder="比如：周五晚系统维护"
            className="mt-1 w-full rounded-md border border-border bg-input px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span className="text-foreground">内容</span>
          <textarea
            value={draft.body}
            onChange={(event) => patch({ body: event.target.value })}
            maxLength={BODY_LIMIT}
            rows={4}
            placeholder="想告诉用户的说明，可以写多行"
            className="mt-1 w-full resize-y rounded-md border border-border bg-input px-3 py-2 text-sm leading-5"
          />
          <span className="mt-1 block text-right text-[11px] text-muted-foreground">
            {draft.body.length} / {BODY_LIMIT}
          </span>
        </label>

        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Megaphone size={14} className="shrink-0" />
          标题和内容至少填一项；两项都空时，通知不会展示。
        </p>
      </div>

      {hasContent ? <NoticePreview title={draft.title} body={draft.body} /> : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          disabled={saveMutation.isPending || !pendingPublish}
          onClick={() => saveMutation.mutate({ ...draft, enabled: true })}
          className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          {saveMutation.isPending
            ? "保存中…"
            : query.data.enabled
              ? "保存修改"
              : "发布通知"}
        </Button>
        <Button
          type="button"
          disabled={saveMutation.isPending || dirty || !query.data.enabled}
          onClick={() => saveMutation.mutate({ ...draft, enabled: false })}
          className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-50"
        >
          停止展示（内容保留）
        </Button>
        {query.data.enabled ? (
          <span className="rounded bg-swf-success-soft px-1.5 py-0.5 text-[10px] text-swf-success">
            展示中
          </span>
        ) : (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            未展示
          </span>
        )}
      </div>

      <p className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
        <Megaphone size={13} className="shrink-0" />
        每次保存都会重新生成这条通知的标识：内容改动后，之前点过「不再显示」的用户也会重新看到。
        只是关掉再打开、内容没变，同样会重新出现一次。
      </p>
    </div>
  )
}

function NoticePreview({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-lg border border-dashed border-border p-3">
      <p className="mb-2 text-[11px] text-muted-foreground">首页效果预览</p>
      <div className="flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <Megaphone size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          {title.trim() ? (
            <p className="text-[13px] font-medium text-foreground">{title.trim()}</p>
          ) : null}
          {body.trim() ? (
            <p className="mt-0.5 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-muted-foreground">
              {body.trim()}
            </p>
          ) : null}
        </div>
        <span className="shrink-0 rounded-md px-2 py-1 text-[12px] text-muted-foreground">
          不再显示
        </span>
      </div>
    </div>
  )
}

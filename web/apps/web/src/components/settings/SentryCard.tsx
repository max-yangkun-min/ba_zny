import {
  getSentrySettings,
  updateSentrySettings,
  type SentryInput,
  type SentrySettings,
} from "@/agent/api/sentry"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Bug, Loader2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"

interface Draft {
  /** null 表示没动过输入框，保存时不回传，服务端保留原值。 */
  dsn: string | null
  environment: string | null
}

export function SentryCard() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)

  const settingsQuery = useQuery({
    queryKey: queryKeys.admin.sentrySettings,
    queryFn: getSentrySettings,
  })

  const settings = settingsQuery.data
  const current: Draft = draft ?? {
    dsn: null,
    environment: null,
  }

  const buildInput = (): SentryInput => ({
    ...(current.dsn === null ? {} : { dsn: current.dsn }),
    ...(current.environment === null ? {} : { environment: current.environment }),
  })

  const saveMutation = useMutation({
    mutationFn: (input: SentryInput) => updateSentrySettings(input),
    onSuccess: (data: SentrySettings) => {
      setDraft(null)
      queryClient.setQueryData(queryKeys.admin.sentrySettings, data)
      toast.success(
        data.enabled
          ? "已保存，错误上报立即生效，无需重启"
          : "已保存，错误上报已关闭，无需重启",
      )
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const update = (patch: Partial<Draft>) => setDraft({ ...current, ...patch })
  const busy = saveMutation.isPending

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div>
        <div className="flex items-center gap-2">
          <Bug size={14} className="shrink-0 text-muted-foreground" />
          <div className="text-xs font-medium text-foreground">错误上报</div>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            仅管理员可见
          </span>
          {settings ? (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] ${
                settings.enabled
                  ? "bg-swf-success-soft text-swf-success"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {settings.enabled ? "已开启" : "未开启"}
            </span>
          ) : null}
        </div>
        <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
          填入 Sentry 的 DSN 后，服务端和网页的崩溃会报到对应项目。保存后立即生效，不用重启。
          已经打开的网页刷新一次才会跟上新配置。
        </div>
      </div>

      {settingsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-muted-foreground">
          <Loader2 size={12} className="animate-spin" /> 加载错误上报配置
        </div>
      ) : (
        <>
          <label className="space-y-1 block">
            <div className="text-[11px] text-foreground">Sentry DSN</div>
            <input
              type="password"
              value={current.dsn ?? ""}
              placeholder={settings?.dsn_preview || "https://...@....ingest.sentry.io/..."}
              onChange={(e) => update({ dsn: e.target.value })}
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
            />
            <div className="text-[10px] text-muted-foreground">
              {settings?.enabled && current.dsn === null
                ? `已配置 ${settings.dsn_preview}，不改就留空`
                : "填入 DSN 并保存即可开启"}
            </div>
          </label>

          <label className="space-y-1 block">
            <div className="text-[11px] text-foreground">环境名</div>
            <input
              type="text"
              value={current.environment ?? settings?.environment ?? ""}
              placeholder="production / staging，可按部署区分错误"
              onChange={(e) => update({ environment: e.target.value })}
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
            />
          </label>

          <div className="flex items-center justify-between gap-3">
            <div className="text-[11px] text-muted-foreground">
              保存后立即生效，无需重启。
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {settings?.enabled ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => saveMutation.mutate({ dsn: "" })}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-swf-danger transition-colors hover:bg-swf-danger-soft disabled:opacity-50"
                >
                  关闭错误上报
                </Button>
              ) : null}
              <Button
                type="button"
                disabled={busy || draft === null}
                onClick={() => saveMutation.mutate(buildInput())}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-swf-primary-hover disabled:opacity-50"
              >
                {saveMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : null}
                保存
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

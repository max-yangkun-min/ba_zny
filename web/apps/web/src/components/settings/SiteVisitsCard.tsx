import {
  getSiteVisitsSettings,
  updateSiteVisitsSettings,
  type SiteVisitsSettings,
} from "@/agent/api/site-visits-config"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Eye, Loader2 } from "lucide-react"
import { toast } from "sonner"

/**
 * Chat 顶部统计条的展示开关。
 *
 * 只管展示：访问记录（UV/PV）由 Go 网关照常采集，关掉不会丢数据，只是不再占
 * Chat 顶部那一行。保存后当前标签页立即生效（写回运行期特性 store），其他已经
 * 打开的页面在下次加载时生效。
 */
export function SiteVisitsCard() {
  const queryClient = useQueryClient()

  const settingsQuery = useQuery({
    queryKey: ["site-visits-settings"],
    queryFn: getSiteVisitsSettings,
  })

  const settings = settingsQuery.data

  const saveMutation = useMutation({
    mutationFn: (input: SiteVisitsSettings) => updateSiteVisitsSettings(input),
    onSuccess: (data) => {
      queryClient.setQueryData(["site-visits-settings"], data)
      useRuntimeFeaturesStore.getState().setFeatures({ siteVisitsVisible: data.visible })
      toast.success(data.visible ? "已开启：Chat 顶部显示访问统计" : "已关闭：只记录，不展示")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const busy = saveMutation.isPending

  return (
    <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div>
        <div className="flex items-center gap-2">
          <Eye size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
          <div className="text-xs font-medium text-[hsl(var(--foreground))]">访问统计展示</div>
          <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            仅管理员可见
          </span>
          {settings ? (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] ${
                settings.visible
                  ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                  : "bg-slate-500/10 text-slate-600"
              }`}
            >
              {settings.visible ? "展示中" : "已隐藏"}
            </span>
          ) : null}
        </div>
        <div className="mt-1 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          Chat 右上角那行「当前在线 · 今日访问 · 总访问」。默认隐藏，只记录不展示；
          打开后所有用户都能看到这行数字。开关只影响展示，访问量照常累计。
        </div>
      </div>

      {settingsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          <Loader2 size={12} className="animate-spin" /> 加载访问统计配置
        </div>
      ) : settingsQuery.isError ? (
        <div className="flex items-center gap-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          读取失败，请稍后重试。
        </div>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => saveMutation.mutate({ visible: !settings?.visible })}
          className="inline-flex items-center gap-2 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs hover:bg-[hsl(var(--accent))] disabled:opacity-50"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : null}
          {settings?.visible ? "关闭展示" : "开启展示"}
        </button>
      )}
    </div>
  )
}

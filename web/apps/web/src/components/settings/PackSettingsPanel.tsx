import { applyStyleDetail } from "@/stores/render-mode-store"
import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { PackProfile, StyleSummary } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/composites/button"
import { Switch } from "@blade-hq/ui/composites/switch"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { getClient } from "@/agent/api/client"
import { useAuthStore } from "@/agent/stores/auth-store"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { toast } from "sonner"

function StylePreview({ style, userId }: { style: StyleSummary; userId: string | undefined }) {
  const { data } = useQuery({
    queryKey: ["style-preview", userId, style.name, style.preview],
    enabled: Boolean(userId && style.preview),
    queryFn: async () => {
      // Use BladeClient so previews use the same account as the style request.
      const response = await getClient().fetch("GET", style.preview)
      if (!response.ok) throw new Error("预览暂时不可用")
      const blob = await response.blob()
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error("预览暂时不可用"))
        reader.readAsDataURL(blob)
      })
    },
    staleTime: Number.POSITIVE_INFINITY,
  })
  return data ? <img src={data} alt={`${style.title}预览`} className="aspect-video w-full rounded-md object-cover" />
    : <div aria-label={`${style.title}预览`} className="aspect-video rounded-md bg-muted" />
}

export function PackSettingsPanel() {
  const userId = useAuthStore((state) => state.user?.id)
  const profile = usePackProfileStore((state) => state.profile)
  const queryClient = useQueryClient()
  const navTabs = useRuntimeFeaturesStore(state => state.navTabs)
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirmDialog()
  const key = ["account-styles", userId]
  const { data, isLoading, error } = useQuery({ queryKey: [...key, navTabs], queryFn: () => getClient().styles.list(), enabled: Boolean(userId) })
  const current = data?.items.find((style) => style.name === profile?.style.name)
  const change = async (work: () => Promise<PackProfile>, message: string) => {
    setBusy(true)
    try {
      const next = await work()
      if (useAuthStore.getState().user?.id !== userId) return
      if (message.startsWith("已更换") || message === "已回到清爽版") applyStyleDetail(next.appearance.detail,true)
      usePackProfileStore.setState({ profile: next, error: null })
      await queryClient.invalidateQueries({ queryKey: key })
      toast.success(message)
    } catch (error) {
      if (useAuthStore.getState().user?.id === userId) toast.error(error instanceof Error ? error.message : "暂时无法更新，请稍后重试")
    } finally { setBusy(false) }
  }
  const select = async (style: StyleSummary) => {
    if (style.unavailable_reason || style.name === profile?.style.name) return
    if (!await confirm({ title: `更换为「${style.title}」？`, description: `对话和数据都会保留。${current?.has_triggers ? "原风格的自动处理会暂停，换回后恢复。" : ""}`, confirmText: "更换" })) return
    if (useAuthStore.getState().user?.id !== userId) return
    await change(() => getClient().styles.select(style.name), `已更换为${style.title}`)
  }
  return <div className="flex min-h-0 flex-1 flex-col">
    {dialog}
    <div className="min-h-0 flex-1 space-y-5 overflow-auto p-5">
    <div><h2 className="font-medium">风格</h2><p className="mt-1 text-sm text-muted-foreground">选一个你喜欢的样子。更换后，对话和数据都会保留。</p></div>
    {isLoading ? <p className="text-sm text-muted-foreground">正在加载风格...</p> : error ? <p role="alert" className="text-sm">风格暂时无法加载，请稍后再试。你仍可以回到清爽版。</p> : <div className="grid grid-cols-2 gap-3">
      {data?.items.map((style) => <button type="button" key={style.name} aria-pressed={style.name === profile?.style.name} aria-label={`选择${style.title}`} disabled={busy || Boolean(style.unavailable_reason) || style.name === profile?.style.name} onClick={() => void select(style)} className="relative space-y-2 rounded-xl border border-border p-3 text-left hover:bg-accent aria-pressed:border-primary disabled:cursor-default">
        <StylePreview style={style} userId={userId} />
        <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium">{style.title}</span>{style.name === profile?.style.name ? <span className="text-xs text-primary">当前</span> : null}</div>
        <p className="text-xs text-muted-foreground">{style.summary}</p>
        {style.unavailable_reason ? <p className="text-xs text-muted-foreground">{style.unavailable_reason}</p> : null}
      </button>)}
    </div>}
    <section aria-label="我的小改动" className="space-y-3">
      <div><h3 className="text-sm font-medium">我的小改动</h3><p className="mt-1 text-xs text-muted-foreground">关掉用不上的。只是不显示，不影响助手使用工具的能力。</p></div>
      {[ ["导航","nav"], ["右侧栏","right"], ["输入框","composer"], ["侧栏信息","sidebar"], ["设置","settings"] ].map(([title,region])=>{
        const items=profile?.adjustments?.filter(item=>item.region.split(".")[0]===region)??[]
        return items.length ? <div key={region} className="space-y-2"><h4 className="text-xs font-medium text-muted-foreground">{title}</h4><div className="grid grid-cols-1 gap-x-5 gap-y-3 sm:grid-cols-2">{items.map(item=><label key={item.id} htmlFor={`style-item-${item.id}`} className="flex items-center justify-between gap-3 text-sm">
        <span>{item.title}</span>
        <Switch id={`style-item-${item.id}`} className="inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-muted transition-colors data-[state=checked]:bg-primary disabled:cursor-not-allowed disabled:opacity-50" thumbClassName="block size-4 translate-x-0.5 rounded-full bg-background shadow transition-transform data-[state=checked]:translate-x-[18px]" aria-label={`显示${item.title}`} checked={item.visible} disabled={busy} onCheckedChange={(visible) => void change(() => getClient().packs.applyLayout([{ op: visible ? "show" : "hide", target: item.id }]), "小改动已保存")} />
      </label>)}</div></div> : null
      })}
    </section>
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-t bg-background px-5 py-4">
      <p className="mr-auto text-xs text-muted-foreground">小改动只对当前风格生效</p>
      <Button className="h-9 rounded-md border border-border bg-background px-3 text-sm hover:bg-accent disabled:opacity-50" disabled={busy || !profile} onClick={() => void change(() => getClient().packs.reset(), "已恢复当前风格默认设置")}>恢复默认</Button>
      <Button className="h-9 rounded-md border border-border bg-background px-3 text-sm hover:bg-accent disabled:opacity-50" disabled={busy} onClick={() => void change(() => getClient().styles.reset(), "已回到清爽版")}>回到清爽版</Button>
    </div>
  </div>
}

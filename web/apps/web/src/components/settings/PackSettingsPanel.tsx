import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { PackProfile, StyleSummary } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/composites/button"
import { Switch } from "@blade-hq/ui/components/switch"
import { LayoutGrid, LockKeyhole } from "lucide-react"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { getClient } from "@/agent/api/client"
import { useAuthStore } from "@/agent/stores/auth-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { toast } from "sonner"
import { NAV_TAB_ICONS } from "@/lib/nav-tabs"
import { SkinThumbnail } from "./SkinThumbnail"

const packSwitchTrackClass = "data-[state=unchecked]:bg-foreground/25 dark:data-[state=unchecked]:bg-foreground/30"

export function PackSettingsPanel() {
  const userId = useAuthStore((state) => state.user?.id)
  const profile = usePackProfileStore((state) => state.profile)
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirmDialog()
  const key = ["account-styles", userId]
  const { data, isLoading, error } = useQuery({ queryKey: key, queryFn: () => getClient().styles.list(), enabled: Boolean(userId) })
  const locked = Boolean(data?.locked || profile?.style_locked)
  const styles = data?.items.filter((style) => !locked || (data.locked ? style.current : style.name === profile?.style.name))
  const change = async (work: () => Promise<PackProfile>, message: string) => {
    setBusy(true)
    try {
      const next = await work()
      if (useAuthStore.getState().user?.id !== userId) return
      usePackProfileStore.setState({ profile: next, error: null })
      await queryClient.invalidateQueries({ queryKey: key })
      toast.success(message)
    } catch (error) {
      if (useAuthStore.getState().user?.id === userId) toast.error(error instanceof Error ? error.message : "暂时无法更新，请稍后重试")
    } finally { setBusy(false) }
  }
  const select = async (style: StyleSummary) => {
    if (locked || style.name === profile?.style.name) return
    if (!await confirm({ title: `更换为「${style.title}」？`, description: "对话和数据都会保留。", confirmText: "更换" })) return
    if (useAuthStore.getState().user?.id !== userId) return
    await change(() => getClient().styles.select(style.name), `已更换为${style.title}`)
  }
  const adjustmentGroups = [
    ["导航", "nav"], ["右侧栏", "right"], ["输入框", "composer"], ["首页", "home"], ["侧栏信息", "sidebar"], ["对话", "chat"], ["设置", "settings"],
  ] as const
  const adjustments = profile?.adjustments ?? []
  const asrEnabled = useRuntimeFeaturesStore((state) => state.asrEnabled)
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col">
    {dialog}
    <div className="min-h-0 flex-1 space-y-5 overflow-auto p-4 sm:p-5">
      <div>
        <h2 className="font-semibold">皮肤</h2>
        <p className="mt-1 text-sm leading-relaxed text-foreground/80">{locked ? "界面样式由单位统一设置。" : "选一个你喜欢的样子。更换后，对话和数据都会保留。"}</p>
      </div>
      {locked && <p className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 p-3 text-sm">
        <LockKeyhole aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span>皮肤由单位统一设置。你仍可以调整下方的入口显示。</span>
      </p>}
      {isLoading ? <p className="text-sm text-foreground/80">正在加载皮肤…</p>
        : error ? <p role="alert" className="text-sm">皮肤暂时无法加载，请稍后再试。{!locked && "你仍可以回到默认皮肤。"}</p>
        : !styles?.length ? <p className="text-sm text-foreground/80">暂无可显示的皮肤。</p>
        : <div className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(180px,1fr))] sm:gap-3">
          {styles.map((style) => {
            const active = style.name === profile?.style.name
            return <button type="button" key={style.name} aria-pressed={active} aria-label={`选择${style.title}`}
              disabled={locked || busy || active}
              onClick={() => void select(style)}
              className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-2.5 text-left enabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-pressed:border-primary aria-pressed:bg-primary/5 disabled:cursor-default sm:p-3">
              <SkinThumbnail style={style} userId={userId} />
              <p className="truncate text-sm font-semibold" title={style.title}>{style.title}</p>
              {(active || (style.default && !locked) || style.source === "style") && <div className="flex flex-wrap gap-1 text-xs">
                {active && <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-foreground">当前</span>}
                {style.default && !locked && <span className="rounded bg-muted px-1.5 py-0.5 text-foreground/80">单位默认</span>}
                {style.source === "style" && <span className="rounded bg-muted px-1.5 py-0.5 text-foreground/80">单位提供</span>}
              </div>}
              {style.summary && <p className="line-clamp-2 text-xs leading-relaxed text-foreground/80" title={style.summary}>{style.summary}</p>}
            </button>
          })}
        </div>}
      <section aria-label="我的小改动" className="space-y-4 rounded-xl border border-border bg-card p-3 sm:p-4">
        <div>
          <h3 className="text-sm font-semibold">我的小改动</h3>
          <p className="mt-1 text-xs leading-relaxed text-foreground/80">关掉用不上的入口，或打开皮肤收起的入口。这些调整只影响显示。</p>
        </div>
        {adjustments.length === 0 && <p className="text-sm text-foreground/80">当前没有可以调整的入口。</p>}
        {adjustmentGroups.map(([title, region]) => {
          const items = adjustments.filter((item) => {
            const group = item.id.startsWith("composer.") ? "composer" : item.region.split(".")[0]
            return group === region
          })
          return items.length ? <div key={region} className="space-y-2 border-t border-border pt-3">
            <h4 className="text-xs font-semibold text-foreground/80">{title}</h4>
            <div className="grid gap-x-5 gap-y-3 md:grid-cols-2">
              {items.map((item) => {
                // 语音按钮只在部署配好语音识别时出现；没配好时开关打开也看不到，直接说明原因。
                const unavailable = item.id === "composer.voice" && !asrEnabled
                return <label key={item.id} htmlFor={`style-item-${item.id}`} className="flex min-w-0 items-center justify-between gap-3 text-sm">
                <span className="min-w-0">
                  <span className="block truncate" title={item.title}>{item.title}</span>
                  {unavailable && <span className="block text-xs text-foreground/60">管理员尚未配置语音识别</span>}
                </span>
                <Switch id={`style-item-${item.id}`} aria-label={`显示${item.title}`} className={packSwitchTrackClass} checked={item.visible && !unavailable} disabled={busy || unavailable}
                  onCheckedChange={(visible) => void change(() => getClient().packs.applyLayout([{ op: visible ? "show" : "hide", target: item.id }]), "小改动已保存")} />
              </label>
              })}
            </div>
          </div> : null
        })}
      </section>
      {!!profile?.miniapps?.length && <section aria-label="单位开放的小程序" className="space-y-3 rounded-xl border border-border bg-card p-3 sm:p-4">
        <div>
          <h3 className="text-sm font-semibold">单位开放的小程序</h3>
          <p className="mt-1 text-xs leading-relaxed text-foreground/80">关掉后，入口和针对你的自动处理会暂停，对话和数据会保留。</p>
        </div>
        {profile.miniapps.map((app) => {
          const Icon = NAV_TAB_ICONS[app.icon ?? ""] ?? LayoutGrid
          return <div key={app.name} className="flex min-w-0 items-center gap-3 border-t border-border pt-3 text-sm">
            <Icon size={16} aria-hidden="true" className="shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="truncate" title={app.title}>{app.title}</p>
              <p className="text-xs text-foreground/80">{[app.nav && "左侧导航", app.right && "右侧页签"].filter(Boolean).join(" · ")}</p>
            </div>
            <Switch aria-label={`显示${app.title}`} className={packSwitchTrackClass} checked={!app.hidden_by_me} disabled={busy}
              onCheckedChange={(visible) => void change(() => getClient().packs.setMiniappHidden(app.name, !visible), visible ? "已打开小程序" : "已关掉小程序")} />
          </div>
        })}
      </section>}
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-4 py-3 sm:gap-3 sm:px-5">
      <p className="mr-auto w-full text-xs text-foreground/80 sm:w-auto">小改动只对当前皮肤生效</p>
      <Button className="h-9 rounded-md border border-border bg-background px-2.5 text-sm hover:bg-accent disabled:opacity-50 sm:px-3" disabled={busy || !profile} onClick={() => void change(() => getClient().packs.reset(), "已恢复当前皮肤默认设置")}>恢复默认</Button>
      {!locked && <Button className="h-9 rounded-md border border-border bg-background px-2.5 text-sm hover:bg-accent disabled:opacity-50 sm:px-3" disabled={busy} onClick={() => void change(() => getClient().styles.reset(), "已回到单位默认皮肤")}>回到单位默认皮肤</Button>}
    </div>
  </div>
}

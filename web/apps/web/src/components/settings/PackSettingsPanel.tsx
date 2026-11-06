import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@blade-hq/ui/composites/button"
import { Switch } from "@blade-hq/ui/composites/switch"
import { getClient } from "@/agent/api/client"
import { useAuthStore } from "@/agent/stores/auth-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { toast } from "sonner"

export function PackSettingsPanel() {
  const userId = useAuthStore((state) => state.user?.id)
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const key = ["account-packs", userId]
  const { data, isLoading, error } = useQuery({ queryKey: key, queryFn: () => getClient().packs.list(), enabled: Boolean(userId) })
  const change = async (name?: string, enabled?: boolean) => {
    setBusy(true)
    try {
      const profile = name ? await (enabled ? getClient().packs.enable(name) : getClient().packs.disable(name)) : await getClient().packs.reset()
      if (useAuthStore.getState().user?.id !== userId) return
      usePackProfileStore.setState({ profile, error: null })
      await queryClient.invalidateQueries({ queryKey: key })
      toast.success(name ? "界面设置已更新" : "已恢复原版")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "暂时无法更新，请稍后重试")
    } finally { setBusy(false) }
  }
  return <div className="space-y-5 overflow-auto p-5">
    <div className="flex items-center justify-between gap-4">
      <div><h2 className="font-medium">我的百变</h2><p className="mt-1 text-sm text-muted-foreground">调整界面，不影响助手使用工具的能力。</p></div>
      <Button className="h-9 shrink-0 rounded-md border border-border bg-background px-3 text-sm font-medium hover:bg-accent disabled:opacity-50" disabled={busy} onClick={() => void change()}>恢复原版</Button>
    </div>
    {isLoading ? <p className="text-sm text-muted-foreground">正在加载百变包...</p> : error ? <p role="alert" className="text-sm">百变包暂时无法加载，请稍后再试。你仍可以恢复原版。</p> : data?.items.length ? data.items.map((item) => <div key={item.manifest.name} className="flex items-center justify-between gap-4 rounded-lg border p-3">
      <div><p className="text-sm font-medium">{item.manifest.title}</p><p className="text-xs text-muted-foreground">{item.enabled ? "已启用" : "已停用"}</p></div>
      <Switch className="inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-muted transition-colors data-[state=checked]:bg-primary disabled:cursor-not-allowed disabled:opacity-50" thumbClassName="block size-4 translate-x-0.5 rounded-full bg-background shadow transition-transform data-[state=checked]:translate-x-[18px]" aria-label={`启用${item.manifest.title}`} checked={item.enabled} disabled={busy} onCheckedChange={(enabled) => void change(item.manifest.name, enabled)} />
    </div>) : <p className="text-sm text-muted-foreground">你正在使用原版。试着对助手说「把右边的浏览器去掉」。</p>}
  </div>
}

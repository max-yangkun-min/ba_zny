import { useEffect } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "@/lib/query-keys"
import { publicConfigQueryKey } from "../api/public-config"
import { isLocalUnitChange } from "../api/unit-change"
import { getClient } from "../api/client"
import { useAuthStore } from "../stores/auth-store"
import { usePackProfileStore } from "../stores/pack-profile-store"
import { useUiStore } from "../stores/ui-store"
import { useRuntimeFeaturesStore } from "../stores/runtime-features-store"
import { canRevealRightTab } from "../lib/right-tab-registry"

export function usePackProfileSync(ready: boolean) {
  const queryClient = useQueryClient()
  const userId = useAuthStore((state) => state.user?.id)
  useEffect(() => usePackProfileStore.subscribe((state) => {
    if (!state.profile) return
    const ui = useUiStore.getState()
    useUiStore.setState({ rightPanelUnreadTabs: ui.rightPanelUnreadTabs.filter(canRevealRightTab) })
  }), [])
  useEffect(() => {
    usePackProfileStore.setState({ profile: null, error: null })
    if (!ready || !userId) return
    const client = getClient()
    let disposed = false
    let controller: AbortController | null = null
    const refresh = () => {
      controller?.abort()
      const current = new AbortController()
      controller = current
      void client.profile.get({ signal: current.signal }).then((profile) => {
        if (disposed || current.signal.aborted) return
        usePackProfileStore.setState({ profile, error: null })
      }).catch((error: unknown) => {
        if (!disposed && !current.signal.aborted) usePackProfileStore.setState({ error: error instanceof Error ? error.message : "界面设置暂时无法加载" })
      })
    }
    const off = client.profile.onChanged((event) => {
      refresh()
      if (!event) void queryClient.invalidateQueries({ queryKey: publicConfigQueryKey })
      if (!event || event.scope === "unit") {
        if (!isLocalUnitChange(event?.unit_change_origin)) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.admin.unit })
        }
        void queryClient.invalidateQueries({ queryKey: ["account-styles"] })
      }
    })
    const offNavigation = useRuntimeFeaturesStore.subscribe((state, previous) => {
      if (state.navTabs !== previous.navTabs) refresh()
    })
    refresh()
    return () => { disposed = true; controller?.abort(); off(); offNavigation() }
  }, [userId, ready, queryClient])
}

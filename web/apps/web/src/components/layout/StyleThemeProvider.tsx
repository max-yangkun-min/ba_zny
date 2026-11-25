import { useEffect } from "react"
import { toast } from "sonner"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { applyStyleTheme } from "@/agent/theme/style-theme"

/** Only the authenticated built-in application owns the document appearance. */
export function StyleThemeProvider({ enabled }: { enabled: boolean }) {
  const theme = usePackProfileStore((state) => state.profile?.appearance.theme ?? "default")
  useEffect(() => applyStyleTheme(enabled ? theme : "default", () => {
    toast.error("风格外观暂时无法加载，请重试或回到默认风格。")
  }), [enabled, theme])
  return null
}

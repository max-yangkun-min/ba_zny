import { useAgentAppearance } from "@/agent/api/public-config"
import { applyBrandingTheme, resolveBrandingTheme } from "@/agent/theme/branding-theme"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useEffect, type ReactNode } from "react"
import { SceneAppearanceProvider } from "./SceneAppearanceContext"

export function BrandingThemeProvider({ children, styleEnabled }: { children: ReactNode; styleEnabled: boolean }) {
  const branding = useAgentAppearance()

  const customStyle = usePackProfileStore((state) => styleEnabled &&
    (state.profile?.appearance.theme === "military" || state.profile?.appearance.theme === "win98" || state.profile?.appearance.theme === "zny"))

  useEffect(() => {
    applyBrandingTheme(customStyle ? null : resolveBrandingTheme(branding.theme))
  }, [branding.theme, customStyle])
  useEffect(() => () => applyBrandingTheme(null), [])

  return <SceneAppearanceProvider appearance={branding}>{children}</SceneAppearanceProvider>
}

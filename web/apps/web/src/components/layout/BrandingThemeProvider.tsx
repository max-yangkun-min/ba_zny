import { useAgentAppearance } from "@/agent/api/public-config"
import { applyBrandingTheme, resolveBrandingTheme } from "@/agent/theme/branding-theme"
import { setBrandingThemeMode } from "@/agent/stores/ui-store"
import { useEffect, type ReactNode } from "react"
import { SceneAppearanceProvider } from "./SceneAppearanceContext"

export function BrandingThemeProvider({ children }: { children: ReactNode }) {
  const branding = useAgentAppearance()

  useEffect(() => {
    applyBrandingTheme(resolveBrandingTheme(branding.theme))
  }, [branding.theme])

  useEffect(() => () => setBrandingThemeMode(null), [])

  return <SceneAppearanceProvider appearance={branding}>{children}</SceneAppearanceProvider>
}

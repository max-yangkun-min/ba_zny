import { useAgentAppearance } from "@/agent/api/public-config"
import { applyBrandingTheme, resolveBrandingTheme } from "@/agent/theme/branding-theme"
import { setBrandingThemeMode } from "@/agent/stores/ui-store"
import { useEffect, type ReactNode } from "react"

export function BrandingThemeProvider({ children }: { children: ReactNode }) {
  const branding = useAgentAppearance()

  useEffect(() => {
    applyBrandingTheme(resolveBrandingTheme(branding.theme))
  }, [branding.theme])

  useEffect(() => () => setBrandingThemeMode(null), [])

  return children
}

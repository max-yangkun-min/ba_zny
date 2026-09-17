import { setBrandingThemeMode } from "../stores/ui-store"

export type BrandingThemeId = "blue" | "green" | "purple" | "orange" | "dark"
export type BrandingThemeMode = "light" | "dark"

export interface BrandingThemePreset {
  id: BrandingThemeId
  mode: BrandingThemeMode
  lightPrimary: string
  lightPrimaryHover: string
  darkPrimary: string
  darkPrimaryHover: string
}

export const THEME_PRESETS: Record<BrandingThemeId, BrandingThemePreset> = {
  blue: {
    id: "blue", mode: "light",
    lightPrimary: "214 100% 45%", lightPrimaryHover: "214 100% 39%",
    darkPrimary: "214 100% 68%", darkPrimaryHover: "214 100% 63%",
  },
  green: {
    id: "green", mode: "light",
    lightPrimary: "142 71% 29%", lightPrimaryHover: "142 71% 24%",
    darkPrimary: "142 60% 55%", darkPrimaryHover: "142 60% 50%",
  },
  purple: {
    id: "purple", mode: "light",
    lightPrimary: "262 83% 48%", lightPrimaryHover: "262 83% 42%",
    darkPrimary: "262 90% 72%", darkPrimaryHover: "262 90% 68%",
  },
  orange: {
    id: "orange", mode: "light",
    lightPrimary: "21 90% 38%", lightPrimaryHover: "21 90% 32%",
    darkPrimary: "21 90% 62%", darkPrimaryHover: "21 90% 57%",
  },
  dark: {
    id: "dark", mode: "dark",
    lightPrimary: "214 100% 45%", lightPrimaryHover: "214 100% 39%",
    darkPrimary: "214 100% 68%", darkPrimaryHover: "214 100% 63%",
  },
}

export function resolveBrandingTheme(value: unknown): BrandingThemePreset {
  if (typeof value !== "string") return THEME_PRESETS.blue
  return THEME_PRESETS[value as BrandingThemeId] ?? THEME_PRESETS.blue
}

export function applyBrandingTheme(preset: BrandingThemePreset): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  root.setAttribute("data-theme", preset.mode)
  root.dataset.brandingTheme = preset.id
  root.style.setProperty("--branding-primary-light", preset.lightPrimary)
  root.style.setProperty("--branding-primary-hover-light", preset.lightPrimaryHover)
  root.style.setProperty("--branding-primary-dark", preset.darkPrimary)
  root.style.setProperty("--branding-primary-hover-dark", preset.darkPrimaryHover)
  setBrandingThemeMode(preset.mode)
}

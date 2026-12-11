// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
vi.hoisted(() => { Object.defineProperty(window, "matchMedia", { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), configurable: true }) })
vi.mock("../lib/right-tab-registry", () => ({ canRevealRightTab: () => true }))
import { setBrandingThemeMode, setStyleTheme, useUiStore } from "../stores/ui-store"
import { applyBrandingTheme, THEME_PRESETS } from "./branding-theme"
afterEach(() => { localStorage.removeItem("blade-theme"); setStyleTheme("default"); setBrandingThemeMode(null) })

it("lets the appearance choose colors and preserves the user's mode across branding", () => {
  useUiStore.getState().setTheme("dark")
  applyBrandingTheme(THEME_PRESETS.orange)
  expect(document.documentElement.dataset.theme).toBe("dark")
  setStyleTheme("military")
  expect(document.documentElement.dataset.theme).toBe("dark")
  applyBrandingTheme(THEME_PRESETS.purple)
  expect(document.documentElement.dataset.theme).toBe("dark")
  setStyleTheme("default")
  expect(document.documentElement.dataset.theme).toBe("dark")
  expect(document.documentElement.style.getPropertyValue("--branding-primary-light")).toBe(THEME_PRESETS.purple.lightPrimary)
})
it("uses the saved default preference during appearance mode and restores deployment mode", () => {
  localStorage.removeItem("blade-theme")
  setBrandingThemeMode("dark")
  expect(document.documentElement.dataset.theme).toBe("dark")
  setStyleTheme("military")
  expect(document.documentElement.dataset.theme).toBe("light")
  setStyleTheme("default")
  expect(document.documentElement.dataset.theme).toBe("dark")
})

it("forces zny to light without overwriting a saved dark preference", () => {
  useUiStore.getState().setTheme("dark")
  setStyleTheme("zny")
  expect(document.documentElement.dataset.theme).toBe("light")
  expect(useUiStore.getState().theme).toBe("dark")
  expect(useUiStore.getState().effectiveTheme).toBe("light")
  expect(localStorage.getItem("blade-theme")).toBe("dark")
  setStyleTheme("default")
  expect(document.documentElement.dataset.theme).toBe("dark")
})

it("forces Win98 to light without overwriting a saved dark preference", () => {
  useUiStore.getState().setTheme("dark")
  setStyleTheme("win98")
  expect(document.documentElement.dataset.theme).toBe("light")
  expect(useUiStore.getState().theme).toBe("dark")
  expect(useUiStore.getState().effectiveTheme).toBe("light")
  expect(localStorage.getItem("blade-theme")).toBe("dark")
  applyBrandingTheme(THEME_PRESETS.dark)
  expect(document.documentElement.dataset.theme).toBe("light")
  setStyleTheme("military")
  expect(document.documentElement.dataset.theme).toBe("dark")
  setStyleTheme("win98")
  setStyleTheme("default")
  expect(document.documentElement.dataset.theme).toBe("dark")
})

it("removes branding colors for a custom style and restores the palette afterward", () => {
  const root = document.documentElement
  applyBrandingTheme(THEME_PRESETS.green)
  expect(root.style.getPropertyValue("--branding-primary-light")).toBe(THEME_PRESETS.green.lightPrimary)
  for (const style of ["military", "win98", "zny"] as const) {
    setStyleTheme(style)
    applyBrandingTheme(null)
    expect(root.dataset.brandingTheme).toBeUndefined()
    expect(root.style.getPropertyValue("--branding-primary-light")).toBe("")
    applyBrandingTheme(THEME_PRESETS.green)
    setStyleTheme("default")
    expect(root.style.getPropertyValue("--branding-primary-light")).toBe(THEME_PRESETS.green.lightPrimary)
  }
})

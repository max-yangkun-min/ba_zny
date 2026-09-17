import { describe, expect, it } from "vitest"
import { resolveBrandingTheme, THEME_PRESETS } from "./branding-theme"

describe("resolveBrandingTheme", () => {
  it.each([
    [undefined, "blue"],
    [null, "blue"],
    ["", "blue"],
    ["invalid", "blue"],
    ["blue", "blue"],
    ["green", "green"],
    ["purple", "purple"],
    ["orange", "orange"],
    ["dark", "dark"],
  ])("resolves %j to %s", (value, expected) => {
    expect(resolveBrandingTheme(value).id).toBe(expected)
  })

  it("provides separate light and dark colors for every preset", () => {
    for (const preset of Object.values(THEME_PRESETS)) {
      expect(preset.lightPrimary).not.toBe(preset.darkPrimary)
      expect(preset.lightPrimaryHover).not.toBe(preset.darkPrimaryHover)
    }
  })
})

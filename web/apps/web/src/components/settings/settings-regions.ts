import type { PackProfile } from "@blade-hq/agent-client"

export type SettingsTab = "packs" | "general" | "profile" | "runtime" | "env-buckets" | "api-keys" | "personal-models" | "advanced" | "more"
export type SettingsPanelTab = Exclude<SettingsTab, "more">
export const settingsPanelIds: Record<SettingsPanelTab, string> = {
  packs: "settings.style", profile: "settings.profile", general: "settings.notify",
  runtime: "settings.runtime", "env-buckets": "settings.env", "api-keys": "settings.api-keys", "personal-models": "settings.models", advanced: "settings.about",
}
export interface SettingsEntry { value: SettingsPanelTab; label: string }
export function settingsRegions(profile: PackProfile | null) {
  const entries = (region: string): SettingsEntry[] => (profile?.regions[region] ?? []).flatMap((component) => {
    const value = (Object.keys(settingsPanelIds) as SettingsPanelTab[]).find((key) => settingsPanelIds[key] === component.id)
    return value ? [{ value, label: component.title }] : []
  })
  const tabs = entries("settings")
  // This escape entry also works while the account profile is loading/unavailable.
  if (!tabs.some((entry) => entry.value === "packs")) tabs.unshift({ value: "packs", label: "皮肤" })
  return { tabs, advanced: entries("settings.advanced") }
}

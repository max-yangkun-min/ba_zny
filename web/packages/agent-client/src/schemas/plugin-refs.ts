export interface PluginRef {
  provider: "plugin"
  plugin: string
  server: string
  id: string
  label: string
}
export function normalizePluginRefs(value: unknown): PluginRef[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || item.provider !== "plugin" ||
      ![item.plugin, item.server, item.id, item.label].every((part) => typeof part === "string" && part)) return []
    const key = JSON.stringify([item.plugin, item.server, item.id])
    if (seen.has(key)) return []
    seen.add(key)
    return [{ provider: "plugin" as const, plugin: item.plugin, server: item.server, id: item.id, label: item.label }]
  })
}

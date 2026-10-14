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


export interface SkillRef {
  provider: "skill"
  id: string
  label: string
}

export type MessageRef = PluginRef | SkillRef

export function normalizeMessageRefs(value: unknown): MessageRef[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((item): MessageRef[] => {
    if (!item || typeof item !== "object") return []
    const ref = item.provider === "skill" && typeof item.id === "string" && item.id &&
      typeof item.label === "string" && item.label
      ? { provider: "skill" as const, id: item.id, label: item.label }
      : normalizePluginRefs([item])[0]
    if (!ref) return []
    const key = ref.provider === "skill" ? JSON.stringify([ref.provider, ref.id]) : JSON.stringify([ref.provider, ref.plugin, ref.server, ref.id])
    if (seen.has(key)) return []
    seen.add(key)
    return [ref]
  })
}

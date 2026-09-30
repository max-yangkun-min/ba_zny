/** An explicit asset selection for one user message, never a persistent session choice. */
export interface TopicAssetRef {
  topic_id: string
  path: string
}

/** Read display identities only. The server rechecks access and resolves current metadata. */
export function normalizeTopicAssetRefs(value: unknown): TopicAssetRef[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || typeof item.topic_id !== "string" || !item.topic_id || typeof item.path !== "string" || !item.path) return []
    const key = JSON.stringify([item.topic_id, item.path])
    if (seen.has(key)) return []
    seen.add(key)
    return [{ topic_id: item.topic_id, path: item.path }]
  })
}

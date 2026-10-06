import type { ToolCallInfo } from "@blade-hq/agent-client/internal"

/** 一条可点击引用的原文，来自保存的插件快照。 */
export interface CitationEntry {
  n: number
  title: string
  text: string
  previewUrl: string | null
  snapshot?: boolean
  toolCallId?: string
  itemId?: string
}

/** 判断两条证据是不是"同一份"——用于识别一轮内不同调用返回了相同内容的命中。 */
function sameEvidence(a: CitationEntry, b: CitationEntry): boolean {
  return (
    a.title === b.title &&
    a.text === b.text &&
    a.toolCallId === b.toolCallId &&
    a.itemId === b.itemId
  )
}

/** Collect saved plugin sources; conflicting numbers remain unclickable. */
export function buildCitationsFromToolCalls(
  toolCalls: ToolCallInfo[] | null | undefined,
): Record<number, CitationEntry> {
  const successfulCalls = (toolCalls ?? []).filter((call) => call.status === "done")
  const merged = new Map<number, CitationEntry>()
  const ambiguous = new Set<number>()
  for (const call of successfulCalls) {
    const hits = parsePluginEvidence(call)
    if (!hits) continue
    for (const hit of hits) {
      const existing = merged.get(hit.n)
      if (existing && !sameEvidence(existing, hit)) {
        ambiguous.add(hit.n)
        continue
      }
      merged.set(hit.n, hit)
    }
  }
  const map: Record<number, CitationEntry> = {}
  for (const [n, hit] of merged) {
    if (ambiguous.has(n)) continue
    map[n] = hit
  }
  return map
}

/** Saved sources travel in trusted projection fields, so refresh and replay
 * need no plugin connection. Numbers and call identity are assigned by runner. */
function parsePluginEvidence(call: ToolCallInfo): CitationEntry[] | undefined {
  const items = call.evidence
  if (!Array.isArray(items)) return undefined
  return items.flatMap((item: unknown): CitationEntry[] => {
    if (!item || typeof item !== "object") return []
    const entry = item as Record<string, unknown>
    if (!Number.isSafeInteger(entry.n) || Number(entry.n) < 1 || (entry.tool_call_id !== call.id && entry.parent_tool_call_id !== call.id) ||
      typeof entry.id !== "string" || typeof entry.title !== "string" || typeof entry.text !== "string") return []
    let url: string | null = null
    if (typeof entry.url === "string") {
      try {
        const parsed = new URL(entry.url)
        if (["https:", "http:"].includes(parsed.protocol) && !parsed.username && !parsed.password) url = parsed.href
      } catch { /* The saved text remains viewable without a source link. */ }
    }
    return [{ n: Number(entry.n), title: entry.title, text: entry.text, snapshot: true,
      toolCallId: String(entry.tool_call_id), itemId: entry.id, previewUrl: url }]
  })
}

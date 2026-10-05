import type { ToolCallInfo } from "@blade-hq/agent-client/internal"
import { formatToolName } from "../display-utils"
import { parseKbSearchResult } from "../tool-renderers/kb-search-result"

/** 一条可点击引用的原文，来自保存的插件快照或旧知识库结果。 */
export interface CitationEntry {
  n: number
  kbName: string
  title: string
  path: string
  page: number | null
  heading: string | null
  text: string
  previewUrl: string | null
  snapshot?: boolean
  toolCallId?: string
  itemId?: string
}

/** 判断两条证据是不是"同一份"——用于识别一轮内不同调用返回了相同内容的命中。 */
function sameEvidence(a: CitationEntry, b: CitationEntry): boolean {
  return (
    a.kbName === b.kbName &&
    a.title === b.title &&
    a.path === b.path &&
    a.page === b.page &&
    a.heading === b.heading &&
    a.text === b.text &&
    a.toolCallId === b.toolCallId &&
    a.itemId === b.itemId
  )
}

/**
 * 从一轮里的工具调用抽取可引用证据。规则：
 * - 插件证据只读可信投影 evidence 字段，并核对具体调用；普通结果文本不产生证据。
 * - 旧知识库仅认成功完成的 kb_search 调用，清理由 #3311 完成。
 * - 汇总本轮全部 kb_search 调用的命中，不只看最后一次。后端（见
 *   `knowledge_base.py build_search_tool_output` 的 `start_index`、
 *   `EngineSkillMixin.allocate_kb_citation_range`）保证本轮内多次 kb_search
 *   调用的编号连续递增、不重叠、不归零，所以回答里的每个 `[n]` 在这一轮里
 *   本该全局唯一，直接汇总即可，不用再靠"只用最后一次"去猜模型引用的是哪次。
 * - 但前端不信任协议 100% 不出错：万一后端真出现同一个编号在不同调用间指向
 *   不同证据的异常情况，这里依然按"冲突就剔除"处理——发现冲突直接从返回的
 *   map 里删掉这个编号，而不是用后来者覆盖前者，避免一旦协议出岔子就退回到
 *   "看起来能点、点开却是错的文档"这个原始 bug。正常情况下这段防御代码不会
 *   被触发。
 *
 * 返回的 map 只包含真的有证据支撑、且没有歧义的编号——`[n]` 是否可点全靠这个
 * map 里有没有对应的 key，不额外维护一个"允许列表"，避免两处状态不同步。
 */
export function buildCitationsFromToolCalls(
  toolCalls: ToolCallInfo[] | null | undefined,
): Record<number, CitationEntry> {
  // 真实工具调用名可能带 provider 前缀（如 "knowledge:kb_search"），跟其余
  // 工具名比较一样统一走 formatToolName 归一化，不直接比较原始字符串。
  const successfulCalls = (toolCalls ?? []).filter((call) => call.status === "done")
  const merged = new Map<number, CitationEntry>()
  const ambiguous = new Set<number>()
  for (const call of successfulCalls) {
    const hits = parsePluginEvidence(call) ??
      (formatToolName(call.name) === "KbSearch" ? parseKbSearchResult(call.result)?.hits : undefined)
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
      toolCallId: String(entry.tool_call_id), itemId: entry.id, kbName: "", path: "", page: null, heading: null, previewUrl: url }]
  })
}

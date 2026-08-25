import type { ToolCallInfo } from "../schemas/message"
import { formatToolName } from "../components/chat/display-utils"
import { parseKbSearchResult } from "../components/chat/tool-renderers/kb-search-result"

/** 一条可点击引用的完整证据：从 kb_search 工具结果的 hit 原样带过来。 */
export interface CitationEntry {
  n: number
  kbName: string
  title: string
  path: string
  page: number | null
  heading: string | null
  text: string
  previewUrl: string | null
}

/** 判断两条证据是不是"同一份"——用于识别一轮内不同调用返回了相同内容的命中。 */
function sameEvidence(a: CitationEntry, b: CitationEntry): boolean {
  return (
    a.kbName === b.kbName &&
    a.title === b.title &&
    a.path === b.path &&
    a.page === b.page &&
    a.heading === b.heading &&
    a.text === b.text
  )
}

/**
 * 从一轮里的工具调用抽取可引用证据。规则：
 * - 只认成功完成的 kb_search 调用（其余工具、失败/进行中的调用都不构成可引用证据）。
 * - 汇总本轮全部 kb_search 调用的命中，不只看最后一次。每次调用的编号都从 1
 *   重新开始（见 `knowledge_base.py build_turn_note` 的说明），回答里的 `[n]`
 *   引用的可能是模型看到的任意一次结果，不保证只引用最后一次——只用最后一次
 *   会把 `[n]` 错配到同编号但来自更早那次调用的证据：角标看起来能点，点开
 *   却是错的文档，比查不到证据还糟。
 * - 同一个编号在不同调用间指向不同证据时（真冲突，不是同一条命中被搜到两次），
 *   这个编号在本轮就是有歧义的，直接从返回的 map 里剔除——不用"最后一次赢"
 *   去猜模型引用的是哪次，宁可显示成纯文本也不给错链接。
 *
 * 返回的 map 只包含真的有证据支撑、且没有歧义的编号——`[n]` 是否可点全靠这个
 * map 里有没有对应的 key，不额外维护一个"允许列表"，避免两处状态不同步。
 */
export function buildCitationsFromToolCalls(
  toolCalls: ToolCallInfo[] | null | undefined,
): Record<number, CitationEntry> {
  // 真实工具调用名可能带 provider 前缀（如 "knowledge:kb_search"），跟其余
  // 工具名比较一样统一走 formatToolName 归一化，不直接比较原始字符串。
  const kbSearchCalls = (toolCalls ?? []).filter(
    (call) => formatToolName(call.name) === "KbSearch" && call.status === "done",
  )
  const merged = new Map<number, CitationEntry>()
  const ambiguous = new Set<number>()
  for (const call of kbSearchCalls) {
    const parsed = parseKbSearchResult(call.result)
    if (!parsed) continue
    for (const hit of parsed.hits) {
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

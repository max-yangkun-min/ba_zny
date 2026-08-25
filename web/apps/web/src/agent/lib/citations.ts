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

/**
 * 从一轮里的工具调用抽取可引用证据。规则：
 * - 只认成功完成的 kb_search 调用（其余工具、失败/进行中的调用都不构成可引用证据）。
 * - 只取本轮最后一次 kb_search 的结果——每次调用编号都从 1 重新开始（见
 *   `knowledge_base.py build_turn_note` 的说明），回答里的 [n] 引用的是模型看到的
 *   最近一次结果，不是这轮所有调用的合集，否则同一个 n 会指向不同证据。
 *
 * 返回的 map 只包含真的有证据支撑的编号——`[n]` 是否可点全靠这个 map 里有没有对应
 * 的 key，不额外维护一个"允许列表"，避免两处状态不同步。
 */
export function buildCitationsFromToolCalls(
  toolCalls: ToolCallInfo[] | null | undefined,
): Record<number, CitationEntry> {
  // 真实工具调用名可能带 provider 前缀（如 "knowledge:kb_search"），跟其余
  // 工具名比较一样统一走 formatToolName 归一化，不直接比较原始字符串。
  const kbSearchCalls = (toolCalls ?? []).filter(
    (call) => formatToolName(call.name) === "KbSearch" && call.status === "done",
  )
  const last = kbSearchCalls[kbSearchCalls.length - 1]
  if (!last) return {}
  const parsed = parseKbSearchResult(last.result)
  if (!parsed) return {}
  const map: Record<number, CitationEntry> = {}
  for (const hit of parsed.hits) {
    map[hit.n] = hit
  }
  return map
}

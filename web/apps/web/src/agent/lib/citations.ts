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

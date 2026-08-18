import type { KbSuggestionItem } from "../components/chat/extensions/kb-mention"
import type { KnowledgeBase } from "../schemas/knowledge-base"

/**
 * `@知识库` 候选：首页和会话内的输入框都从 `useKnowledgeBases()`（blade_hub
 * `GET /api/kb`）拿同一份列表，这里只负责整形和按输入过滤——两边各写一份
 * 过滤规则就会出现只有一侧修好的 bug。
 */
export function toKbSuggestionItems(knowledgeBases: readonly KnowledgeBase[]): KbSuggestionItem[] {
  return knowledgeBases.map((kb) => ({
    kind: "kb",
    kbId: kb.id,
    name: kb.name,
    description: kb.description ?? "",
  }))
}

/**
 * 输入里出现路径分隔符时用户是在浏览文件目录，知识库分组整个收起；
 * 否则按名称 / 描述子串匹配（不区分大小写）。
 */
export function filterKbSuggestions(items: readonly KbSuggestionItem[], query: string): KbSuggestionItem[] {
  if (query.includes("/") || query.includes("\\")) return []
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...items]
  return items.filter(
    (item) =>
      item.name.toLowerCase().includes(normalized) ||
      item.description.toLowerCase().includes(normalized),
  )
}

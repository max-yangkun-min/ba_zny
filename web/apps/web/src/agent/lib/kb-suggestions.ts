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
 * 知识库候选和本地文件候选在 `@` 菜单里是 `Promise.all` 并发拉的：Hub 配置了但
 * 慢或不可达时，本来秒回的文件候选会被知识库这条请求的超时（走注册中心代理，
 * 可能到 10s）一起拖住——一个可选外部服务的延迟不该拖累本来正常工作的文件补全。
 * 这里给知识库候选加个短超时：超时就先交回空数组，不阻塞文件候选返回；React
 * Query 那边的请求不会被取消，还在后台跑，通常用户下一次按键（菜单查询会
 * 重新调一次 `items()`）知识库分组就已经从缓存/已完成的请求里补上了。
 */
export const KB_SUGGESTION_TIMEOUT_MS = 300

export function withKbSuggestionTimeout<T>(
  promise: Promise<T[]>,
  timeoutMs: number = KB_SUGGESTION_TIMEOUT_MS,
): Promise<T[]> {
  return Promise.race([
    promise,
    new Promise<T[]>((resolve) => {
      setTimeout(() => resolve([]), timeoutMs)
    }),
  ])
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

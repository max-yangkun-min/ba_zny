import type { KbSuggestionItem } from "../extensions/kb-mention"

/** 知识库列表里候选需要的字段（blade_hub `GET /api/kb`）。 */
export interface KnowledgeBaseSummary {
  id: number
  name: string
  description?: string | null
}

/**
 * `@知识库` 候选：首页和会话内的输入框都从 `useKnowledgeBases()`（blade_hub
 * `GET /api/kb`）拿同一份列表，这里只负责整形和按输入过滤——两边各写一份
 * 过滤规则就会出现只有一侧修好的 bug。
 */
export function toKbSuggestionItems(knowledgeBases: readonly KnowledgeBaseSummary[]): KbSuggestionItem[] {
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
 * 这里给知识库候选加个短超时：超时就先交回空数组，不阻塞文件候选返回；不取消
 * 底层请求，它还在后台跑，配合 `notifyWhenKbSuggestionsArriveLate` 在真结果到了
 * 之后把知识库分组补进已经打开的菜单——TipTap 的 suggestion 不会自己重新调用
 * `items()`，光靠"下一次按键"接不住"用户 @ 完不再打字"这种情况。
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
 * 配合 `withKbSuggestionTimeout`：这次 `items()` 因为超时空手而归（`raced` 为空）
 * 时，挂一个回调，真结果（哪怕比超时晚）到了就通知调用方——回调里怎么把结果塞回
 * 界面由调用方决定（组件里握着 TipTap 的 render 生命周期，这里只管"迟到了要不要
 * 通知"这条纯逻辑，不碰 DOM/React）。`raced` 非空（超时内已经拿到真实结果，或者
 * 知识库本来就是空列表）时什么都不做——不重复触发一次回调。
 */
export function notifyWhenKbSuggestionsArriveLate<T>(
  kbPromise: Promise<T[]>,
  raced: T[],
  onLate: (items: T[]) => void,
): void {
  if (raced.length > 0) return
  void kbPromise.then((lateItems) => {
    if (lateItems.length > 0) onLate(lateItems)
  })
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

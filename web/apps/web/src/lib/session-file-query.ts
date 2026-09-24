import { queryOptions } from "@tanstack/react-query"
import { apiFetchText } from "@/agent"
import { getActiveQueryClient } from "@/agent/lib/auth-query-cache"
import { queryKeys } from "@/lib/query-keys"

/**
 * 会话工作区里一个文本文件的内容：界面上的只读展示与编辑器（stores/editor-store.ts）
 * 读同一份缓存，文件变化时 event-bridge 按 `["session-file", sessionId, path]` 失效。
 */
export function sessionFileTextQueryOptions(sessionId: string, path: string) {
  return queryOptions({
    queryKey: queryKeys.sessionFiles.text(sessionId, path),
    queryFn: ({ signal }) =>
      apiFetchText(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
        { signal },
      ),
    enabled: Boolean(sessionId),
  })
}

/**
 * 给编辑器读文件用：`fresh` 时一定走网络（已有在途请求就复用那一次），否则缓存新鲜就直接用。
 * 文件变更事件先失效缓存、再通知编辑器刷新，两边只发一次请求。
 */
export function fetchSessionFileText(
  sessionId: string,
  path: string,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<string> {
  return getActiveQueryClient().fetchQuery({
    ...sessionFileTextQueryOptions(sessionId, path),
    ...(fresh ? { staleTime: 0 } : {}),
  })
}

/** 保存成功后把已保存的内容写进缓存，只读展示立即更新，不必重拉。 */
export function setSessionFileText(sessionId: string, path: string, content: string) {
  getActiveQueryClient().setQueryData(queryKeys.sessionFiles.text(sessionId, path), content)
}

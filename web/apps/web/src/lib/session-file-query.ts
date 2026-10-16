import { queryOptions } from "@tanstack/react-query"
import { apiFetchText } from "@/agent"
import { getActiveQueryClient } from "@/agent/lib/auth-query-cache"
import { queryKeys } from "@/lib/query-keys"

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

export function setSessionFileText(sessionId: string, path: string, content: string) {
  getActiveQueryClient().setQueryData(queryKeys.sessionFiles.text(sessionId, path), content)
}

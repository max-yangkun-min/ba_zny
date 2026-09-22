import type { PreviewTarget } from "@/agent"
import { resolveSessionFilePreviewTarget } from "@/agent/lib/session-file-preview"
import { useQuery } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { PreviewLoading } from "./PreviewLoading"

/** Only the visible file reference loads content; late responses stay in their own query. */
export function SessionFilePreview({ target, children }: {
  target: PreviewTarget
  children: (file: PreviewTarget) => ReactNode
}) {
  const sessionId = target.bridgeSessionId
  const file = useQuery({
    queryKey: ["session-file-preview", sessionId, target.content, target.revision],
    enabled: Boolean(sessionId),
    queryFn: () => {
      if (!sessionId) throw new Error("缺少文件所属会话")
      return resolveSessionFilePreviewTarget(sessionId, target.content)
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // A reference means the current file, not the snapshot from an earlier opening.
    staleTime: 0,
  })
  if (!sessionId || file.isError) {
    return <div role="alert" className="p-4 text-sm text-[hsl(var(--muted-foreground))]">
      无法打开文件，文件可能已移动或删除。
    </div>
  }
  if (!file.data) return <PreviewLoading />
  return children({ ...file.data, title: target.title ?? file.data.title, revision: target.revision, bridgeSessionId: target.bridgeSessionId })
}

import { useSessionStore, useUiStore } from "@/agent"
import { openSessionFileInPreview } from "@/agent/lib/open-session-file"
import { useEffect, useRef } from "react"
import { toast } from "sonner"

/**
 * Opens a file passed by the global search route after the target session is ready.
 * The URL is only a hand-off between routes; the existing preview loader remains the
 * single place that decides whether and how a file can be previewed.
 */
export function useOpenSessionFileQuery(sessionId: string | null | undefined) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const handledRef = useRef<string | null>(null)

  useEffect(() => {
    if (!sessionId || activeSessionId !== sessionId || typeof window === "undefined") return

    const params = new URLSearchParams(window.location.search)
    const path = params.get("file")?.trim()
    if (!path) {
      handledRef.current = null
      return
    }

    const name = params.get("name")?.trim() || path.split("/").pop() || path
    const key = `${sessionId}:${path}:${name}`
    if (handledRef.current === key) return
    handledRef.current = key

    // Consume the hand-off before loading so a rerender or a refresh cannot open it twice.
    params.delete("file")
    params.delete("name")
    const nextQuery = params.toString()
    const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`
    window.history.replaceState(window.history.state, "", nextUrl)

    void openSessionFileInPreview(sessionId, path, name, pushArtifact).then((opened) => {
      if (!opened) {
        toast.error("文件已移动或暂时无法打开")
      }
    })
  }, [activeSessionId, pushArtifact, sessionId])
}
